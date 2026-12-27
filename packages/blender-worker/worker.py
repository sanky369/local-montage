import argparse
import ast
import json
import os
import queue
import sys
import threading
import time
import traceback
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

WORKER_DIR = os.path.dirname(os.path.abspath(__file__))
if WORKER_DIR not in sys.path:
    sys.path.insert(0, WORKER_DIR)

import bpy
from gpu_setup import apply_render_profile, configure_cycles_gpu
from introspect import describe_scene

ALLOWED_HOSTS = {"127.0.0.1", "localhost", "[::1]", "::1"}


def _helper_dependencies(sources):
    """Return reachable helper names, or None to conservatively include all."""
    base = os.path.join(WORKER_DIR, "helpers")
    pending = list(sources)
    selected = set()

    def include(name):
        module = name.split(".")[0]
        filename = module + ".py"
        if filename not in selected and os.path.isfile(os.path.join(base, filename)):
            selected.add(filename)
            pending.append(os.path.join(base, filename))

    for name in ("__init__", "story", "picking"):
        include(name)
    while pending:
        filename = pending.pop()
        with open(filename, encoding="utf-8-sig") as stream:
            tree = ast.parse(stream.read(), filename=filename)
        local = os.path.dirname(filename) == base
        for node in ast.walk(tree):
            if isinstance(node, ast.Call):
                callee = getattr(node.func, "id", getattr(node.func, "attr", ""))
                if callee in ("__import__", "import_module", "exec", "eval", "run_path"):
                    return None
            if isinstance(node, ast.Import):
                for alias in node.names:
                    if alias.name == "helpers":
                        return None
                    if alias.name.startswith("helpers."):
                        include(alias.name[8:])
            if isinstance(node, ast.ImportFrom):
                name = node.module or ""
                if name == "helpers" or (local and node.level and not name):
                    for alias in node.names:
                        if alias.name == "*":
                            return None
                        include(alias.name)
                elif name.startswith("helpers."):
                    include(name[8:])
                elif local and node.level:
                    include(name)
    return sorted(selected)


def _collect_ast_dependencies(entry_py_path: str, project_dir: str, visited: set[str] | None = None) -> list[str]:
    """Use Python's ast module to collect transitive local `assets` module imports."""
    if visited is None:
        visited = set()
    abs_entry = os.path.abspath(entry_py_path)
    if abs_entry in visited or not os.path.isfile(abs_entry):
        return []
    visited.add(abs_entry)

    with open(abs_entry, "r", encoding="utf-8") as f:
        source = f.read()
    tree = ast.parse(source, filename=abs_entry)

    rel_entry = os.path.relpath(abs_entry, os.path.abspath(project_dir))
    entry_parts = rel_entry.replace("\\", "/").split("/")
    current_pkg_parts: list[str] = []
    if len(entry_parts) > 1:
        current_pkg_parts = entry_parts[:-1]

    candidates: list[str] = []

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name == "assets" or alias.name.startswith("assets."):
                    candidates.append(alias.name)
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            if node.level > 0 and current_pkg_parts:
                up = max(0, len(current_pkg_parts) - (node.level - 1))
                base_parts = current_pkg_parts[:up]
                if mod:
                    base_parts.extend(mod.split("."))
                full_mod = ".".join(base_parts)
            else:
                full_mod = mod

            if full_mod == "assets":
                for alias in node.names:
                    if alias.name != "*":
                        candidates.append(f"assets.{alias.name}")
            elif full_mod.startswith("assets."):
                candidates.append(full_mod)
                for alias in node.names:
                    if alias.name != "*":
                        candidates.append(f"{full_mod}.{alias.name}")

    discovered: list[str] = []
    abs_proj = os.path.abspath(project_dir)
    for mod in candidates:
        parts = mod.split(".")
        as_py = os.path.join(abs_proj, *parts) + ".py"
        as_init = os.path.join(abs_proj, *parts, "__init__.py")
        for cand in (as_py, as_init):
            if os.path.isfile(cand):
                norm = os.path.abspath(cand)
                if norm not in discovered:
                    discovered.append(norm)
                for sub in _collect_ast_dependencies(norm, abs_proj, visited):
                    if sub not in discovered:
                        discovered.append(sub)

    return sorted(set(discovered))


class WorkerState:
    def __init__(self, auth_token: str | None = None) -> None:
        self.started_at = time.monotonic()
        self.auth_token = auth_token
        self.current_shot_id: str | None = None
        self.current_project_dir: str | None = None
        self.project_sys_paths: list[str] = []
        self.lock = threading.Lock()
        self.busy = False
        self.active_job_id: str | None = None
        self.jobs: dict[str, dict] = {}
        self.task_queue: queue.Queue = queue.Queue()
        self.should_stop = False

        scene = bpy.context.scene
        self.gpu_backend, self.gpu_devices = configure_cycles_gpu(scene)

    def reset_scene(self) -> None:
        bpy.ops.wm.read_factory_settings(use_empty=True)
        # Clean up orphaned images/materials/node_groups left by previous shot
        for coll in (bpy.data.images, bpy.data.materials, bpy.data.node_groups):
            for item in list(coll):
                if item.users == 0:
                    try:
                        coll.remove(item)
                    except Exception:
                        pass
        self.current_shot_id = None

    def _prepare_sys_path(self, project_dir: str | None) -> None:
        if WORKER_DIR not in sys.path:
            sys.path.insert(0, WORKER_DIR)

        # Remove previously injected project paths so switching projects A -> B -> A never resolves stale assets
        for old_p in list(self.project_sys_paths):
            while old_p in sys.path:
                sys.path.remove(old_p)
        self.project_sys_paths.clear()

        if project_dir:
            norm_proj = os.path.abspath(project_dir)
            sys.path.insert(0, norm_proj)
            self.project_sys_paths.append(norm_proj)
            self.current_project_dir = norm_proj

        # Purge cached project `assets` modules so edits to assets/*.py reload cleanly in the warm worker
        to_delete = [
            name
            for name in list(sys.modules.keys())
            if name == "assets" or name.startswith("assets.")
        ]
        for mod_name in to_delete:
            del sys.modules[mod_name]

    def run_script(
        self,
        script_path: str | None = None,
        source: str | None = None,
        shot_id: str | None = None,
        project_dir: str | None = None,
        clean: bool = False,
        params: dict | None = None,
        width: int | None = None,
        height: int | None = None,
        fps: int | None = None,
    ) -> dict:
        t0 = time.monotonic()
        if clean or (shot_id and shot_id != self.current_shot_id) or (
            project_dir and os.path.abspath(project_dir) != self.current_project_dir
        ):
            self.reset_scene()

        self._prepare_sys_path(project_dir)
        if self.current_project_dir and os.path.isdir(self.current_project_dir):
            os.chdir(self.current_project_dir)

        if script_path:
            abs_script = os.path.abspath(script_path)
            if not os.path.exists(abs_script):
                raise FileNotFoundError(f"Shot script not found: {abs_script}")
            with open(abs_script, "r", encoding="utf-8") as f:
                code_str = f.read()
            filename = abs_script
        elif source is not None:
            code_str = source
            filename = "<inline_shot>"
        else:
            raise ValueError("Either script_path or source must be provided")

        namespace = {
            "__name__": "__main__",
            "__file__": filename,
            "MONTAGE_PARAMS": params or {},
            "MONTAGE_PROJECT_DIR": self.current_project_dir,
        }
        compiled = compile(code_str, filename, "exec")
        try:
            exec(compiled, namespace)
        except SystemExit as sysex:
            raise RuntimeError(f"Shot script called sys.exit({sysex.code})") from sysex

        scene = bpy.context.scene
        if width:
            scene.render.resolution_x = int(width)
        if height:
            scene.render.resolution_y = int(height)
        if fps:
            scene.render.fps = int(fps)
        scene.frame_set(int((params or {}).get("frame", scene.frame_start)))
        bpy.context.view_layer.update()
        if self.current_project_dir:
            from helpers import story
            story.apply(self.current_project_dir, shot_id, filename)
        self.current_shot_id = shot_id or filename

        return {
            "ok": True,
            "shot_id": self.current_shot_id,
            "elapsed_ms": round((time.monotonic() - t0) * 1000, 2),
        }


STATE: WorkerState | None = None


def _format_exception(exc: BaseException) -> dict:
    tb_str = traceback.format_exc()
    extracted = traceback.extract_tb(exc.__traceback__)
    err_file = None
    err_line = None
    if extracted:
        last = extracted[-1]
        err_file = last.filename
        err_line = last.lineno
    elif isinstance(exc, SyntaxError):
        err_file = exc.filename
        err_line = exc.lineno
    return {
        "ok": False,
        "error_type": type(exc).__name__,
        "message": str(exc),
        "file": err_file,
        "line": err_line,
        "traceback": tb_str,
    }


def _execute_task(route: str, body: dict) -> tuple[int, dict]:
    assert STATE is not None
    t0 = time.monotonic()

    if route == "/reset":
        STATE.reset_scene()
        return 200, {"ok": True, "elapsed_ms": round((time.monotonic() - t0) * 1000, 2)}

    if route == "/shutdown":
        STATE.should_stop = True
        return 200, {"ok": True, "shutting_down": True}

    if route == "/ast_deps":
        script_path = body.get("script_path")
        project_dir = body.get("project_dir")
        if not script_path or not project_dir:
            raise ValueError("script_path and project_dir are required")
        files = _collect_ast_dependencies(script_path, project_dir)
        return 200, {"ok": True, "files": files, "helpers": _helper_dependencies([script_path, *files]), "elapsed_ms": round((time.monotonic() - t0) * 1000, 2)}

    if route == "/run":
        res = STATE.run_script(
            script_path=body.get("script_path"),
            source=body.get("source"),
            shot_id=body.get("shot_id"),
            project_dir=body.get("project_dir"),
            clean=bool(body.get("clean", False)),
            params=body.get("params"),
            width=body.get("width"),
            height=body.get("height"),
            fps=body.get("fps"),
        )
        res["scene"] = describe_scene(bpy.context.scene)
        return 200, res

    if route == "/describe":
        if body.get("script_path") or body.get("source") is not None:
            STATE.run_script(
                script_path=body.get("script_path"),
                source=body.get("source"),
                shot_id=body.get("shot_id"),
                project_dir=body.get("project_dir"),
                clean=bool(body.get("clean", False)),
                params=body.get("params"),
                width=body.get("width"),
                height=body.get("height"),
                fps=body.get("fps"),
            )
        else:
            scene = bpy.context.scene
            if body.get("width"):
                scene.render.resolution_x = int(body["width"])
            if body.get("height"):
                scene.render.resolution_y = int(body["height"])
            if body.get("fps"):
                scene.render.fps = int(body["fps"])
        if body.get("frame") is not None:
            bpy.context.scene.frame_set(int(body["frame"]))
            bpy.context.view_layer.update()
        scene_desc = describe_scene(bpy.context.scene)
        return 200, {
            "ok": True,
            "scene": scene_desc,
            "elapsed_ms": round((time.monotonic() - t0) * 1000, 2),
        }

    if route == "/still":
        frames = body.get("frames") or [1]
        if len(frames) > 6:
            raise ValueError(f"Too many frames requested ({len(frames)}). Maximum is 6 per /still call.")
        if body.get("script_path") or body.get("source") is not None:
            STATE.run_script(
                script_path=body.get("script_path"),
                source=body.get("source"),
                shot_id=body.get("shot_id"),
                project_dir=body.get("project_dir"),
                clean=bool(body.get("clean", False)),
                params=body.get("params"),
                width=body.get("width"), height=body.get("height"), fps=body.get("fps"),
            )
        scene = bpy.context.scene
        prof = apply_render_profile(
            scene,
            profile=body.get("quality", "draft"),
            engine=body.get("engine"),
            width=body.get("width"),
            height=body.get("height"),
            fps=body.get("fps"),
            samples=body.get("samples"),
        )
        out_dir = os.path.abspath(body.get("output_dir") or os.path.join(WORKER_DIR, "_tmp_stills"))
        os.makedirs(out_dir, exist_ok=True)

        if hasattr(scene.render.image_settings, "media_type"):
            scene.render.image_settings.media_type = "IMAGE"
        scene.render.image_settings.file_format = "PNG"
        if (body.get("params") or {}).get("master"):
            scene.render.image_settings.color_depth = '16'
        scene.render.image_settings.color_mode = "RGBA" if body.get("transparent") else "RGB"
        if body.get("transparent"):
            scene.render.film_transparent = True

        rendered_paths: list[str] = []
        for f in frames:
            frame_num = int(f)
            scene.frame_set(frame_num)
            out_path = os.path.join(out_dir, f"still_f{frame_num:04d}.png")
            scene.render.filepath = out_path
            bpy.ops.render.render(write_still=True)
            rendered_paths.append(out_path)

        return 200, {
            "ok": True,
            "paths": rendered_paths,
            "render_profile": prof,
            "elapsed_ms": round((time.monotonic() - t0) * 1000, 2),
        }

    if route == "/render":
        if body.get("script_path") or body.get("source") is not None:
            STATE.run_script(
                script_path=body.get("script_path"),
                source=body.get("source"),
                shot_id=body.get("shot_id"),
                project_dir=body.get("project_dir"),
                clean=bool(body.get("clean", False)),
                params=body.get("params"),
                width=body.get("width"), height=body.get("height"), fps=body.get("fps"),
            )
        scene = bpy.context.scene
        prof = apply_render_profile(
            scene,
            profile=body.get("quality", "draft"),
            engine=body.get("engine"),
            width=body.get("width"),
            height=body.get("height"),
            fps=body.get("fps"),
            samples=body.get("samples"),
        )
        frame_start = int(body.get("frame_start") or scene.frame_start)
        frame_end = int(body.get("frame_end") or scene.frame_end)
        scene.frame_start = frame_start
        scene.frame_end = frame_end

        out_dir = os.path.abspath(body.get("output_dir") or os.path.join(WORKER_DIR, "_tmp_renders"))
        os.makedirs(out_dir, exist_ok=True)
        fmt = (body.get("format") or "png_sequence").lower()

        if fmt == "mp4":
            if hasattr(scene.render.image_settings, "media_type"):
                scene.render.image_settings.media_type = "VIDEO"
            scene.render.image_settings.file_format = "FFMPEG"
            scene.render.ffmpeg.format = "MPEG4"
            scene.render.ffmpeg.codec = "H264"
            out_file = os.path.join(out_dir, "render.mp4")
            scene.render.filepath = out_file
            bpy.ops.render.render(animation=True)
            return 200, {
                "ok": True,
                "format": "mp4",
                "mp4_path": out_file,
                "frame_start": frame_start,
                "frame_end": frame_end,
                "fps": prof["fps"],
                "render_profile": prof,
                "elapsed_ms": round((time.monotonic() - t0) * 1000, 2),
            }

        if hasattr(scene.render.image_settings, "media_type"):
            scene.render.image_settings.media_type = "IMAGE"
        scene.render.image_settings.file_format = "PNG"
        if (body.get("params") or {}).get("master"):
            scene.render.image_settings.color_depth = '16'
        scene.render.image_settings.color_mode = "RGBA" if body.get("transparent") else "RGB"
        if body.get("transparent"):
            scene.render.film_transparent = True
        scene.render.filepath = os.path.join(out_dir, "frame_")
        # Only the compositor's content-addressed frame cache opts into resume.
        if body.get("resume"):
            from checkpoints import discard_partial
            discard_partial(out_dir, frame_start, frame_end, prof["width"], prof["height"])
            scene.render.use_overwrite = False
            scene.render.use_placeholder = False
        from helpers.picking import track
        with track(scene, out_dir):
            bpy.ops.render.render(animation=True)
        frames = [
            os.path.join(out_dir, f"frame_{f:04d}.png")
            for f in range(frame_start, frame_end + 1)
            if os.path.exists(os.path.join(out_dir, f"frame_{f:04d}.png"))
        ]
        return 200, {
            "ok": True,
            "format": "png_sequence",
            "frame_dir": out_dir,
            "pattern": os.path.join(out_dir, "frame_%04d.png"),
            "frame_count": len(frames),
            "frame_start": frame_start,
            "frame_end": frame_end,
            "fps": prof["fps"],
            "render_profile": prof,
            "elapsed_ms": round((time.monotonic() - t0) * 1000, 2),
        }

    return 404, {"ok": False, "error": f"Unknown route: {route}"}


class WorkerHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args) -> None:
        pass

    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)
        self.close_connection = True

    def _validate_host_origin(self) -> bool:
        host_hdr = (self.headers.get("Host") or "").split(":")[0].lower()
        if host_hdr and host_hdr not in ALLOWED_HOSTS:
            self._send_json(403, {"ok": False, "error": f"Forbidden Host: {host_hdr}"})
            return False
        origin = self.headers.get("Origin")
        if origin:
            parsed = urlparse(origin)
            if (parsed.hostname or "").lower() not in ALLOWED_HOSTS:
                self._send_json(403, {"ok": False, "error": f"Forbidden Origin: {origin}"})
                return False
        return True

    def _validate_auth(self) -> bool:
        assert STATE is not None
        if not STATE.auth_token:
            return True
        auth = self.headers.get("Authorization") or ""
        if auth != f"Bearer {STATE.auth_token}":
            self._send_json(401, {"ok": False, "error": "Unauthorized"})
            return False
        return True

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", "0") or 0)
        if length <= 0:
            return {}
        chunks: list[bytes] = []
        remaining = length
        while remaining > 0:
            chunk = self.rfile.read(remaining)
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        return json.loads(b"".join(chunks).decode("utf-8"))

    def do_GET(self) -> None:
        assert STATE is not None
        if not self._validate_host_origin():
            return

        if self.path == "/health":
            with STATE.lock:
                payload = {
                    "ok": True,
                    "blender_version": bpy.app.version_string,
                    "python_version": sys.version.split()[0],
                    "gpu_backend": STATE.gpu_backend,
                    "gpu_devices": STATE.gpu_devices,
                    "current_shot_id": STATE.current_shot_id,
                    "busy": STATE.busy,
                    "active_job_id": STATE.active_job_id,
                    "uptime_ms": round((time.monotonic() - STATE.started_at) * 1000, 2),
                }
            self._send_json(200, payload)
            return

        if self.path.startswith("/jobs/"):
            if not self._validate_auth():
                return
            job_id = self.path[len("/jobs/") :]
            with STATE.lock:
                job = STATE.jobs.get(job_id)
                snapshot = dict(job) if job else None
            if snapshot is None:
                self._send_json(404, {"ok": False, "error": f"Unknown job: {job_id}"})
                return
            self._send_json(200, snapshot)
            return

        self._send_json(404, {"ok": False, "error": f"Unknown route: {self.path}"})

    def do_POST(self) -> None:
        assert STATE is not None
        if not self._validate_host_origin() or not self._validate_auth():
            return

        try:
            body = self._read_json()
        except Exception as exc:
            self._send_json(400, {"ok": False, "error": f"Invalid JSON: {exc}"})
            return

        if self.path not in ("/reset", "/shutdown", "/ast_deps", "/run", "/describe", "/still", "/render"):
            self._send_json(404, {"ok": False, "error": f"Unknown route: {self.path}"})
            return

        # Async job mode for long renders (never hits Node fetch 300s headers timeout)
        if self.path == "/render" and bool(body.get("async", False)):
            job_id = uuid.uuid4().hex[:12]
            with STATE.lock:
                STATE.jobs[job_id] = {
                    "ok": True,
                    "job_id": job_id,
                    "status": "queued",
                    "created_at": time.time(),
                }
            STATE.task_queue.put({"job_id": job_id, "route": self.path, "body": body, "event": None})
            self._send_json(202, {"ok": True, "job_id": job_id, "status": "queued"})
            return

        done_ev = threading.Event()
        holder: dict = {}
        STATE.task_queue.put(
            {"job_id": None, "route": self.path, "body": body, "event": done_ev, "holder": holder}
        )
        done_ev.wait()
        self._send_json(holder["status"], holder["payload"])


def main() -> None:
    global STATE
    argv = sys.argv
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    else:
        argv = []

    parser = argparse.ArgumentParser(description="Persistent warm Blender worker")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=4322)
    parser.add_argument("--token", default=None)
    args = parser.parse_args(argv)

    STATE = WorkerState(auth_token=args.token)
    server = ThreadingHTTPServer((args.host, args.port), WorkerHandler)
    server.daemon_threads = True

    http_thread = threading.Thread(target=server.serve_forever, daemon=True)
    http_thread.start()

    print(
        json.dumps(
            {
                "event": "worker_ready",
                "host": args.host,
                "port": args.port,
                "blender": bpy.app.version_string,
                "gpu_backend": STATE.gpu_backend,
                "gpu_devices": STATE.gpu_devices,
                "auth_required": bool(args.token),
            }
        ),
        flush=True,
    )

    try:
        while not STATE.should_stop:
            try:
                task = STATE.task_queue.get(timeout=0.2)
            except queue.Empty:
                continue

            job_id = task["job_id"]
            with STATE.lock:
                STATE.busy = True
                STATE.active_job_id = job_id
                if job_id and job_id in STATE.jobs:
                    STATE.jobs[job_id]["status"] = "running"

            try:
                status, payload = _execute_task(task["route"], task["body"])
            except Exception as exc:
                status, payload = 400, _format_exception(exc)
            finally:
                # Do not keep a project (or deliver worktree) folder as cwd: Windows cannot remove it while held
                try:
                    os.chdir(WORKER_DIR)
                except OSError:
                    pass

            with STATE.lock:
                STATE.busy = False
                STATE.active_job_id = None
                if job_id and job_id in STATE.jobs:
                    if status >= 400 or payload.get("ok") is False:
                        STATE.jobs[job_id] = {
                            "ok": False,
                            "job_id": job_id,
                            "status": "error",
                            "error": payload,
                        }
                    else:
                        STATE.jobs[job_id] = {
                            "ok": True,
                            "job_id": job_id,
                            "status": "done",
                            "result": payload,
                        }

            if task.get("event") is not None:
                task["holder"]["status"] = status
                task["holder"]["payload"] = payload
                task["event"].set()
    except KeyboardInterrupt:
        pass
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()
