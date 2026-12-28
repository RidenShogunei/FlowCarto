"""Build the assistant archives and verify all installable beta artifacts."""
import hashlib
import json
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile


def require(condition, message):
    if not condition:
        raise ValueError(message)


def verify_vsix(path, package):
    with ZipFile(path) as bundle:
        manifest = json.loads(bundle.read("extension/package.json"))
        fields = ("name", "version", "publisher", "repository")
        require(all(manifest.get(key) == package[key] for key in fields),
                "VSIX has a stale package.json")
        require(b"Microsoft.VisualStudio.Code.PreRelease" in bundle.read("extension.vsixmanifest"),
                "VSIX is missing its pre-release flag")
        for folder, pattern in [("analyzer", "*.py"), ("examples/checkout", "*")]:
            for item in Path(folder).glob(pattern):
                if item.is_file():
                    require(bundle.read("extension/" + item.as_posix()) == item.read_bytes(),
                            f"VSIX is missing the current {item}")
        for file in ("extension.cjs", "script-structure.cjs", "index.html", "workbench.js"):
            require(bundle.getinfo("extension/dist/" + file).file_size, f"Empty {file}")
        for file in ("canvas.cjs", "viewer.js", "viewer.css"):
            require(bundle.getinfo("extension/dist/canvas/" + file).file_size, f"Missing shared canvas {file}")
        require(bundle.testzip() is None, "VSIX CRC error")


def build_codex(output, version):
    # A clean directory prevents files from an earlier build entering the release.
    with TemporaryDirectory() as temp:
        root = Path(temp)
        subprocess.run(["node", "scripts/package-codex.mjs", str(root)], check=True)
        with ZipFile(output, "w", compression=ZIP_DEFLATED) as bundle:
            for file in sorted(root.rglob("*")):
                if file.is_file():
                    bundle.write(file, file.relative_to(root).as_posix())
    with ZipFile(output) as bundle:
        plugin = "plugins/flowcarto/"
        scripts = plugin + "skills/flowcarto/scripts/"
        meta = json.loads(bundle.read(plugin + "plugin.json"))
        require(meta["version"] == version, "Codex and VSIX versions differ")
        for file in (".agents/plugins/marketplace.json", plugin + "LICENSE",
                     plugin + "THIRD_PARTY_NOTICES.txt", plugin + "skills/flowcarto/SKILL.md"):
            require(bundle.getinfo(file).file_size, f"Empty {file}")
        for file in ("inspect.cjs", "canvas.cjs", "viewer.css", "viewer.js"):
            require(bundle.getinfo(scripts + file).file_size, f"Empty {file}")
        for file in Path("analyzer").glob("*.py"):
            require(bundle.read(scripts + file.as_posix()) == file.read_bytes(), f"Stale {file}")
        require(bundle.testzip() is None, "Codex ZIP CRC error")


def build_opencode(output, version):
    with TemporaryDirectory() as temp:
        root = Path(temp)
        subprocess.run(["node", "scripts/package-opencode.mjs", str(root)], check=True)
        with ZipFile(output, "w", compression=ZIP_DEFLATED) as bundle:
            for file in sorted(root.rglob("*")):
                if file.is_file():
                    bundle.write(file, file.relative_to(root).as_posix())
    with ZipFile(output) as bundle:
        skill = "skills/flowcarto/"
        meta = json.loads(bundle.read(skill + "flowcarto.json"))
        require(meta == {"name": "flowcarto", "version": version}, "OpenCode version differs")
        for name in ("SKILL.md", "LICENSE", "THIRD_PARTY_NOTICES.txt", "scripts/inspect.cjs",
                     "scripts/canvas.cjs", "scripts/viewer.js", "scripts/viewer.css"):
            require(bundle.getinfo(skill + name).file_size, f"Missing OpenCode {name}")
        require(bundle.read("install.mjs") == Path("scripts/install-opencode.mjs").read_bytes(),
                "Stale OpenCode installer")
        for file in Path("analyzer").glob("*.py"):
            require(bundle.read(skill + "scripts/" + file.as_posix()) == file.read_bytes(), f"Stale {file}")
        require(bundle.testzip() is None, "OpenCode ZIP CRC error")


def main():
    package = json.loads(Path("package.json").read_text(encoding="utf-8"))
    version = package["version"]
    vsix = Path(f"{package['name']}-{version}.vsix")
    dist = Path("dist")
    codex = dist / f"flowcarto-codex-{version}.zip"
    opencode = dist / f"flowcarto-opencode-{version}.zip"
    verify_vsix(vsix, package)
    build_codex(codex, version)
    build_opencode(opencode, version)
    with ZipFile(vsix) as editor, ZipFile(codex) as canvas, ZipFile(opencode) as open_canvas:
        for name in ("viewer.js", "viewer.css", "canvas.cjs"):
            require(editor.read("extension/dist/canvas/" + name) ==
                    canvas.read("plugins/flowcarto/skills/flowcarto/scripts/" + name) ==
                    open_canvas.read("skills/flowcarto/scripts/" + name),
                    f"Editor, Codex and OpenCode builds diverged: {name}")
        require(canvas.read("plugins/flowcarto/skills/flowcarto/SKILL.md") ==
                open_canvas.read("skills/flowcarto/SKILL.md"), "Assistant instructions diverged")
    checksums = "".join(
        f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {path.name}\n"
        for path in (vsix, codex, opencode)
    )
    (dist / "SHA256SUMS").write_text(checksums, encoding="ascii", newline="\n")
    print(checksums, end="")


if __name__ == "__main__":
    main()
