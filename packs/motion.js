// Seekable GSAP helpers. Copy alongside the composition's index.html.
window.MontageMotion = function (tl, input = window.MONTAGE || {}) {
  const node = (selector) => {
    const el = typeof selector === 'string' ? document.querySelector(selector) : selector;
    if (!el) throw Error('Missing element ' + selector);
    return el;
  };
  const at = (id) => {
    const event = input.events?.find((e) => e.id === id);
    if (!event) throw Error('Missing animation event ' + id);
    return event.sec;
  };
  const enter = (target, start, duration = 0.35) =>
    tl.fromTo(node(target), { autoAlpha: 0, y: 18 }, { autoAlpha: 1, y: 0, duration, ease: 'power3.out' }, start);
  const exit = (target, start, duration = 0.25) =>
    tl.to(node(target), { autoAlpha: 0, y: -12, duration, ease: 'power2.in' }, start);
  function stroke(target, start, duration) {
    const p = node(target),
      n = p.getTotalLength();
    tl.fromTo(
      p,
      { strokeDasharray: n, strokeDashoffset: n },
      { strokeDashoffset: 0, duration, ease: 'power2.inOut' },
      start,
    );
  }
  function fit(target, maximum, minimum = 28) {
    const el = node(target);
    for (let size = maximum; size >= minimum; size--) {
      el.style.fontSize = size + 'px';
      if (el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight) return size;
    }
    throw Error('Text does not fit ' + el.id);
  }
  function number(target, from, to, start, duration, decimals = 0) {
    const el = node(target),
      counter = { value: from };
    const update = () => {
      el.textContent = counter.value.toFixed(decimals);
    };
    update();
    tl.to(counter, { value: to, duration, onUpdate: update, ease: 'power2.inOut' }, start);
  }
  function bars(targets, values, max, start) {
    const nodes = [...document.querySelectorAll(targets)];
    if (nodes.length !== values.length || !(max > 0)) throw Error('Invalid series');
    nodes.forEach((el, i) => {
      if (!(values[i] >= 0 && values[i] <= max)) throw Error('Value outside chart axis');
      tl.fromTo(
        el,
        { scaleY: 0, transformOrigin: '50% 100%' },
        { scaleY: values[i] / max, duration: 0.4, ease: 'power2.out' },
        start + i * 0.06,
      );
    });
  }
  function follow(target, dx = 0, dy = -32) {
    const el = node(target),
      parent = el.offsetParent || document.body;
    if (!input.anchors?.length) throw Error('Set overlay.follow and register a Blender entity');
    const w = parent.clientWidth,
      h = parent.clientHeight;
    input.anchors.forEach((box, i) => {
      const props = box
        ? {
            autoAlpha: 1,
            x: Math.max(0, Math.min(w - el.offsetWidth, ((box[1] + box[3]) * w) / 2 + dx - el.offsetWidth / 2)),
            y: Math.max(0, Math.min(h - el.offsetHeight, box[2] * h + dy - el.offsetHeight)),
          }
        : { autoAlpha: 0 };
      tl.set(el, props, i / input.fps);
    });
  }
  function pose(target, rotation, pivot, start, duration) {
    tl.to(node(target), { rotation, transformOrigin: pivot, duration, ease: 'sine.inOut' }, start);
  }
  function mouth(shapes, cues) {
    const all = Object.values(shapes).map(node);
    for (const { start, end, value } of cues) {
      if (!shapes[value] || end <= start) throw Error('Invalid mouth cue ' + value);
      tl.set(all, { visibility: 'hidden' }, start);
      tl.set(node(shapes[value]), { visibility: 'visible' }, start);
      tl.set(all, { visibility: 'hidden' }, end);
      if (shapes.X) tl.set(node(shapes.X), { visibility: 'visible' }, end);
    }
  }
  function axes(target, maximum, units, steps = 4) {
    if (!Number.isFinite(maximum) || maximum <= 0 || !units || !Number.isInteger(steps) || steps < 1 || steps > 30)
      throw Error('Invalid axis');
    const el = node(target);
    el.replaceChildren();
    for (let i = steps; i >= 0; i--) {
      const tick = document.createElement('div');
      tick.textContent = Number(((i * maximum) / steps).toPrecision(5)) + ' ' + units;
      el.appendChild(tick);
    }
    Object.assign(el.style, { display: 'flex', flexDirection: 'column', justifyContent: 'space-between' });
  }
  function wipe(target, start, duration) {
    return tl.fromTo(
      node(target),
      { clipPath: 'inset(0 100% 0 0)' },
      { clipPath: 'inset(0 0% 0 0)', duration, ease: 'power2.inOut' },
      start,
    );
  }
  function transfer(target, destination, start, duration) {
    const el = node(target),
      a = el.getBoundingClientRect(),
      b = node(destination).getBoundingClientRect();
    if (!a.width || !a.height) throw Error('Measure visible elements before transfer');
    return tl.to(
      el,
      {
        transformOrigin: '0 0',
        x: '+=' + (b.left - a.left),
        y: '+=' + (b.top - a.top),
        scaleX: b.width / a.width,
        scaleY: b.height / a.height,
        duration,
        ease: 'power2.inOut',
      },
      start,
    );
  }
  function emphasize(target, start, duration, strength = 1.08) {
    return tl.to(
      node(target),
      { scale: strength, yoyo: true, repeat: 1, duration: duration / 2, ease: 'sine.inOut' },
      start,
    );
  }
  function gaze(target, x, y, radius, start, duration = 0.12) {
    const f = Math.min(1, radius / (Math.hypot(x, y) || 1));
    return tl.to(node(target), { x: x * f, y: y * f, duration, ease: 'power2.out' }, start);
  }
  function gesture(target, angle, pivot, start, duration) {
    pose(target, -angle * 0.1, pivot, start, duration * 0.2);
    pose(target, angle * 1.07, pivot, start + duration * 0.2, duration * 0.55);
    pose(target, angle, pivot, start + duration * 0.75, duration * 0.25);
  }
  function focusMask(canvas, rows, entity) {
    canvas.height = rows.length;
    canvas.width = rows[0].reduce((n, run) => n + run[0], 0);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'rgba(0,0,0,.55)';
    rows.forEach((row, y) => {
      let x = 0;
      for (const [length, id] of row) {
        if (id !== entity) ctx.fillRect(x, y, length, 1);
        x += length;
      }
    });
  }
  function bounds() {
    return [...document.querySelectorAll('[data-entity]')].map((el) => ({
      id: el.dataset.entity,
      text: el.innerText,
      box: el.getBoundingClientRect().toJSON(),
      visible: el.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
    }));
  }
  return {
    at,
    enter,
    exit,
    stroke,
    fit,
    number,
    bars,
    follow,
    pose,
    mouth,
    bounds,
    axes,
    wipe,
    transfer,
    emphasize,
    gaze,
    gesture,
    focusMask,
  };
};
