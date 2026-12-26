#!/usr/bin/python3
"""Sign the latest mpegIO macOS build locally. Never run code from the artifact."""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from uuid import uuid4

REPO = "plworkshop/mpegIO"
PROFILE = "mpegIO-notary"
TEAM = "363UD8QBXY"
ROOT = Path(__file__).resolve().parent
ENTITLEMENTS = ROOT / "src-tauri" / "Entitlements.plist"
REQUIREMENT = f'=anchor apple generic and certificate leaf[subject.OU] = "{TEAM}"'
os.environ["GH_REPO"] = REPO
os.environ["PATH"] = "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin"


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def api(path, *args):
    return json.loads(output("gh", "api", f"repos/{REPO}/{path}", *args))


def digest(path):
    return "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()


def latest_build():
    runs = api("actions/workflows/macos.yml/runs?branch=main&per_page=10")["workflow_runs"]
    run = next((r for r in runs if r["event"] in ("push", "workflow_dispatch")
                and r["head_repository"]["full_name"] == REPO and r["head_branch"] == "main"), None)
    if not run:
        sys.exit("Нет сборок macos.yml из main.")
    print("GitHub Actions:", run["html_url"], flush=True)
    if run["status"] != "completed":
        subprocess.check_call(["gh", "run", "watch", str(run["id"]), "--exit-status", "--compact"])
    elif run["conclusion"] != "success":
        sys.exit("Последняя сборка неуспешна. Проверьте GitHub Actions.")
    artifacts = api(f"actions/runs/{run['id']}/artifacts")["artifacts"]
    matches = [a for a in artifacts if a["name"] == "mpegIO-macos-arm64" and not a["expired"]]
    if len(matches) != 1:
        sys.exit("Артефакт недоступен. Запустите macOS build для main на GitHub.")
    return run, matches[0]


@contextmanager
def mounted_app(dmg):
    mount = dmg.parent / "mount"
    subprocess.check_call(["hdiutil", "attach", dmg, "-readonly", "-nobrowse", "-mountpoint", mount, "-quiet"])
    try:
        app = mount / "mpegIO.app"
        if app.is_symlink() or any(p.is_symlink() for p in app.rglob("*")):
            sys.exit("В приложении обнаружены неожиданные символьные ссылки.")
        yield app
    finally:
        subprocess.check_call(["hdiutil", "detach", mount, "-quiet"])


def prepare(artifact, work, identity):
    archive = work.parent / "artifact.zip"
    if not archive.exists():
        print("Скачиваю архив GitHub…", flush=True)
        command = ["gh", "api", f"repos/{REPO}/actions/artifacts/{artifact['id']}/zip"]
        with subprocess.Popen(command, stdout=subprocess.PIPE) as download, (work / "download").open("wb") as f:
            while chunk := download.stdout.read(1024 * 1024):
                f.write(chunk)
                print(f"\rЗагружено {f.tell() * 100 // artifact['size_in_bytes']}%", end="", flush=True)
            print()
            if download.wait():
                sys.exit("Загрузка не завершена.")
        (work / "download").replace(archive)
    if digest(archive) != artifact["digest"]:
        archive.unlink()
        sys.exit("Контрольная сумма архива GitHub не совпала.")
    source = work / "source.dmg"
    with zipfile.ZipFile(archive) as z:
        name, = z.namelist()
        if not re.fullmatch(r"mpegIO_[0-9]+\.[0-9]+\.[0-9]+_aarch64\.dmg", name):
            sys.exit("Неожиданное имя образа.")
        with z.open(name) as src, source.open("wb") as dst:
            shutil.copyfileobj(src, dst)

    image = work / "image"
    image.mkdir()
    app = image / "mpegIO.app"
    with mounted_app(source) as original:
        shutil.copytree(original, app, symlinks=True)
    contents = app / "Contents"
    info = plistlib.loads((contents / "Info.plist").read_bytes())
    version = info["CFBundleShortVersionString"]
    if (info["CFBundleIdentifier"] != "app.mpegio.desktop" or info["CFBundleExecutable"] != "mpegio"
            or name != f"mpegIO_{version}_aarch64.dmg"):
        sys.exit("Идентификатор или версия приложения не совпадает с образом.")
    subprocess.check_call(["codesign", "--verify", "--deep", "--strict", app])
    print("Подписываю FFmpeg, FFprobe, CLI и mpegIO.app…", flush=True)
    for item in ("MacOS/ffmpeg", "MacOS/ffprobe", "Resources/bin/mpegio", None):
        target = contents / item if item else app
        # Signing again drops the app's entitlements: without them macOS refuses the microphone.
        extra = [] if item else ["--entitlements", ENTITLEMENTS]
        subprocess.check_call(["codesign", "--force", "--timestamp", "--options", "runtime", *extra, "--sign", identity, target])
        subprocess.check_call(["codesign", "--verify", "--strict", target])
    subprocess.check_call(["codesign", "--verify", "--deep", "--strict", app])
    (image / "Applications").symlink_to("/Applications")
    subprocess.check_call([sys.executable, ROOT / "scripts" / "dmg-window.py", image])
    dmg = work / name
    # HFS+: on APFS Finder may not find the window's background.
    subprocess.check_call(["hdiutil", "create", "-volname", "mpegIO", "-srcfolder", image, "-fs", "HFS+", "-format", "UDZO", dmg])
    subprocess.check_call(["codesign", "--timestamp", "--sign", identity, dmg])
    subprocess.check_call(["codesign", "--verify", "--strict", dmg])
    return dmg


def notarize(artifact, folder, identity):
    receipt = folder / "submission.json"
    if not receipt.exists():
        with tempfile.TemporaryDirectory(dir=folder) as temp:
            dmg = prepare(artifact, Path(temp), identity)
            dmg = dmg.replace(folder / dmg.name)
        print("Отправляю образ в Apple…", flush=True)
        result = output("xcrun", "notarytool", "submit", dmg, "-p", PROFILE, "-f", "json")
        receipt.write_text(result)
    submission = json.loads(receipt.read_text())["id"]
    dmg, = folder.glob("*.dmg")
    print("Заявка Apple:", submission, flush=True)
    status = json.loads(output("xcrun", "notarytool", "wait", submission, "-p", PROFILE, "-f", "json"))["status"]
    if status != "Accepted":
        subprocess.call(["xcrun", "notarytool", "log", submission, "-p", PROFILE])
        sys.exit(f"Apple: {status}. Публикация остановлена.")
    subprocess.check_call(["xcrun", "stapler", "staple", dmg])
    subprocess.check_call(["xcrun", "stapler", "validate", dmg])
    subprocess.check_call(["codesign", "--verify", "--strict", "-R", REQUIREMENT, dmg])
    subprocess.check_call(["spctl", "--assess", "--type", "open", "--context", "context:primary-signature", "-vv", dmg])
    with mounted_app(dmg) as app:
        subprocess.check_call(["codesign", "--verify", "--deep", "--strict", "-R", REQUIREMENT, app])
        subprocess.check_call(["spctl", "--assess", "--type", "execute", "-vv", app])
        if "com.apple.security.device.audio-input" not in output("codesign", "-d", "--entitlements", "-", "--xml", app):
            sys.exit("В подписи нет разрешения на микрофон. Публикация остановлена.")
        if not all((app.parent / name).is_file() for name in (".DS_Store", ".background.tiff")):
            sys.exit("В образе нет оформления окна установки. Публикация остановлена.")
    checksum = dmg.with_suffix(".dmg.sha256")
    checksum.write_text(f"{digest(dmg)[7:]}  {dmg.name}\n")
    print("Готово:", dmg)
    return dmg, checksum


def publish(files):
    tag = "v" + files[0].name.split("_")[1]
    release = api(f"releases/tags/{tag}")
    existing = {a["name"]: a for a in release["assets"]}
    hashes = {f.name: digest(f) for f in files}
    if all(existing.get(name, {}).get("digest") == sha for name, sha in hashes.items()):
        print("Эти файлы уже опубликованы.")
        return
    print(f"Публикация в {release['html_url']} заменит одноимённые файлы DMG и SHA-256.")
    if input(f"Для подтверждения введите {tag}, для отмены нажмите Enter: ").strip() != tag:
        print("Публикация отменена.")
        return

    # Upload and verify both new assets before touching the existing release files.
    suffix = uuid4().hex[:10]
    with tempfile.TemporaryDirectory(dir=files[0].parent) as temp:
        staged = [Path(temp) / f"{f.name}.pending-{suffix}" for f in files]
        for target, original in zip(staged, files):
            os.link(original, target)
        subprocess.check_call(["gh", "release", "upload", tag, *staged])
    path = f"releases/{release['id']}"
    assets = {a["name"]: a for a in api(path)["assets"]}
    for f, new in zip(files, staged):
        if assets[new.name]["digest"] != hashes[f.name] or assets.get(f.name, {}).get("id") != existing.get(f.name, {}).get("id"):
            sys.exit("Файлы релиза изменились. Исходные файлы не заменены.")

    renamed = []
    try:
        for f, new in zip(files, staged):
            if f.name in existing:
                old = existing[f.name]["id"]
                api(f"releases/assets/{old}", "-X", "PATCH", "-f", f"name={f.name}.previous-{suffix}")
                renamed.append((old, f.name))
            asset_id = assets[new.name]["id"]
            api(f"releases/assets/{asset_id}", "-X", "PATCH", "-f", f"name={f.name}")
            renamed.append((asset_id, new.name))
        published = {a["name"]: a["digest"] for a in api(path)["assets"] if a["name"] in hashes}
        if published != hashes:
            sys.exit("Проверка опубликованных файлов не прошла.")
    except (Exception, SystemExit, KeyboardInterrupt):
        for asset_id, name in reversed(renamed):
            api(f"releases/assets/{asset_id}", "-X", "PATCH", "-f", f"name={name}")
        raise
    for name in hashes:
        if name in existing:
            output("gh", "api", f"repos/{REPO}/releases/assets/{existing[name]['id']}", "-X", "DELETE")
    print("Опубликовано:", release["html_url"])


def main():
    if sys.argv[1:] not in ([], ["--check"]):
        sys.exit("Использование: release-mac.command [--check]")
    identities = output("security", "find-identity", "-v", "-p", "codesigning")
    identity = re.search(rf'([0-9A-F]{{40}}) "Developer ID Application: [^"]+ \({TEAM}\)"', identities)
    if not identity:
        sys.exit("Не найден действующий сертификат Developer ID Application для mpegIO.")
    output("xcrun", "notarytool", "history", "-p", PROFILE, "-f", "json")
    run, artifact = latest_build()
    print("Сборка main:", run["head_sha"], flush=True)
    folder = ROOT / "target" / "mac-release" / str(artifact["id"])
    folder.mkdir(parents=True, exist_ok=True)
    files = notarize(artifact, folder, identity[1])
    if "--check" not in sys.argv:
        publish(files)


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        sys.exit(f"Ошибка команды {error.cmd[0]} (код {error.returncode}).")
