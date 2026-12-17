#!/usr/bin/env bash
# Copyright (c) Microsoft Corporation. All rights reserved.
# Licensed under the MIT License. See License.txt in the project root for license information.
set -euo pipefail
cd "$(dirname "$0")/../.."
version=$(node -p "require('./product.json').otrionVersion")
arch=$(node -p 'process.arch')
package="dist/v$version/Otrion-$version-linux-$arch.deb"
test "$(dpkg-deb -f "$package" Package)" = otrion
test "$(dpkg-deb -f "$package" Version)" = "$version"
test "$(dpkg-deb -f "$package" Architecture)" = "$(dpkg --print-architecture)"
sudo apt-get install -y "./$package"
test "$(stat -c '%U:%G:%a' /usr/share/otrion/chrome-sandbox)" = root:root:4755
test "$(readlink -f /usr/bin/otrion)" = /usr/share/otrion/bin/otrion
desktop-file-validate /usr/share/applications/org.otrion.ide.desktop /usr/share/applications/org.otrion.ide.UrlHandler.desktop
node -e 'require("node:assert/strict").equal(require("/usr/share/otrion/resources/app/product.json").otrionLinuxPackage, "deb")'
# The CLI exercises the installed Electron runtime without requiring a display.
env -u ELECTRON_RUN_AS_NODE otrion --version
# Reinstall exercises the package upgrade lifecycle as well.
sudo apt-get install --reinstall -y "./$package"
sudo apt-get purge -y otrion
test ! -e /usr/bin/otrion
test ! -e /usr/share/otrion/otrion
test ! -e /usr/share/applications/org.otrion.ide.desktop
