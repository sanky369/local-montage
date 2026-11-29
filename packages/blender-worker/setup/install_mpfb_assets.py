"""Install the MakeHuman system asset pack (CC0: skins, eyes, eyebrows, eyelashes, hair, teeth)
into MPFB's user data folder, so helpers.people can dress characters.

    blender --background --factory-startup --python install_mpfb_assets.py [-- <pack.zip>]

Without a zip path it downloads the pack (~280 MB) from the MakeHuman community file server.
Prints MPFB_ASSETS:<json> with the installed counts.
"""
import json
import os
import sys
import tempfile
import urllib.request

import addon_utils
import bpy

URLS = [
    "https://files.makehumancommunity.org/asset_packs/makehuman_system_assets/makehuman_system_assets_cc0.zip",
    "https://files2.makehumancommunity.org/asset_packs/makehuman_system_assets/makehuman_system_assets_cc0.zip",
]
MPFB = "bl_ext.blender_org.mpfb"

argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
addon_utils.enable(MPFB, default_set=True)
from bl_ext.blender_org.mpfb.services.assetservice import AssetService  # noqa: E402
from bl_ext.blender_org.mpfb.services.locationservice import LocationService  # noqa: E402

zip_path = argv[0] if argv else None
tmp_dir = None
if not zip_path:
    tmp_dir = tempfile.mkdtemp(prefix="mpfb_assets_")
    zip_path = os.path.join(tmp_dir, "makehuman_system_assets_cc0.zip")
    for url in URLS:
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "local-montage-setup/1.0"})
            with urllib.request.urlopen(req, timeout=900) as r, open(zip_path, "wb") as f:
                while chunk := r.read(1 << 20):
                    f.write(chunk)
            break
        except Exception as e:  # try the mirror
            print(f"download failed from {url}: {e}")
    else:
        raise SystemExit("could not download the MakeHuman system asset pack")

target = LocationService.get_user_data()
err = AssetService.fix_and_extract_asset_pack_zip(zip_path, target)
if err:
    raise SystemExit(f"asset pack install failed: {err}")
AssetService.update_all_asset_lists()
result = {
    "target": target,
    "skins": len(AssetService.list_mhmat_assets("skins")),
    "eyes": len(AssetService.list_mhclo_assets("eyes")),
    "hair": len(AssetService.list_mhclo_assets("hair")),
    "eyebrows": len(AssetService.list_mhclo_assets("eyebrows")),
}
if tmp_dir:
    try:
        os.remove(zip_path)
        os.rmdir(tmp_dir)
    except OSError:
        pass
print("MPFB_ASSETS:" + json.dumps(result))
