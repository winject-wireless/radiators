"""Apply the Radiators launcher artwork to the generated Capacitor project."""

from pathlib import Path
from shutil import copyfile
from xml.etree import ElementTree

editor = Path(__file__).resolve().parents[1]
main = editor / "android/app/src/main"
resources = main / "res/mipmap-nodpi"
manifest = main / "AndroidManifest.xml"
android = "http://schemas.android.com/apk/res/android"
ElementTree.register_namespace("android", android)
document = ElementTree.parse(manifest, parser=ElementTree.XMLParser(
    target=ElementTree.TreeBuilder(insert_comments=True)
))
application = document.find("application")
if application is None:
    raise ValueError(f"Missing application in {manifest}")

resources.mkdir(exist_ok=True)
copyfile(editor / "app-icon-512.png", resources / "radiators.png")
for attribute in ("icon", "roundIcon"):
    application.set(f"{{{android}}}{attribute}", "@mipmap/radiators")
document.write(manifest, encoding="utf-8", xml_declaration=True)
