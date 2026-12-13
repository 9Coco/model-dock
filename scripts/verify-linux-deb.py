# SPDX-License-Identifier: GPL-3.0-or-later
"""Verify the Debian BYOK distribution in place without installing the app."""
import argparse
import json
import re
import subprocess
import tarfile
from email.parser import Parser
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RETIRED = re.compile(
    r"(^|/)(flowbridge|modeldock-network[^/]*|local\.modeldock\.network\..*"
    r"|sing-box[^/]*|wintun\.dll)(/|$)", re.IGNORECASE
)


def require(condition, message):
    if not condition:
        raise ValueError(message)


def verify(package):
    fields = Parser().parsestr(subprocess.check_output(["dpkg-deb", "-f", package], text=True))
    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    require(fields["Package"] == "model-dock" and fields["Version"] == version,
            f"Expected model-dock {version}, got {fields['Package']} {fields['Version']}")
    depends = fields.get("Depends", "") + ", " + fields.get("Pre-Depends", "")
    deps = set(re.findall(r"(?:^|[,|])\s*([\w.+-]+)", depends))
    require("python3-secretstorage" in deps, "Missing Linux Copilot credential backend")
    require(not deps.intersection({"modeldock-network", "iproute2", "polkitd", "pkexec", "systemd"}),
            "Unexpected privileged networking dependency")

    expected = {
        "app.asar", "app.asar.unpacked/node_modules/sql.js/dist/sql-wasm.wasm",
        "licenses/modeldock/LICENSE", "licenses/modeldock/LICENSE-MIT",
        "licenses/modeldock/THIRD_PARTY_NOTICES.md", "icons/modeldock.png",
    }
    with subprocess.Popen(["dpkg-deb", "--fsys-tarfile", package], stdout=subprocess.PIPE) as unpack:
        try:
            with tarfile.open(fileobj=unpack.stdout, mode="r|") as archive:
                for member in archive:
                    name = member.name.removeprefix("./")
                    require(not RETIRED.search(name), f"Retired network resource: {name}")
                    prefix, separator, path = name.partition("/resources/")
                    if separator and prefix.startswith("opt/") and path in expected:
                        require(member.isfile() and member.size > 0, f"Invalid app file: {name}")
                        expected.remove(path)
        finally:
            unpack.stdout.close()
        require(unpack.wait() == 0, "Unable to inspect Debian package")
    require(not expected, f"Missing app files: {sorted(expected)}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package", type=Path)
    args = parser.parse_args()
    try:
        verify(args.package)
    except (ValueError, OSError, subprocess.CalledProcessError, tarfile.TarError) as error:
        parser.exit(1, f"{args.package}: {error}\n")
    print(f"Verified BYOK package: {args.package}")
