#!/usr/bin/env bash
# Replaces the packaged inno_updater.exe with one built from Microsoft's sources under Otrion's name and icon.
# inno_updater applies a downloaded Windows update after the application quits. The prebuilt
# build/win32/inno_updater.exe names Visual Studio Code in its progress window, errors and file details.
set -euo pipefail
cd "$(dirname "$0")/../.."

updater=$1
test -f "$updater"

# Otrion uses stock Electron and stages the entire app under {app}\_.
# Pin the last revision with this layout. 0.26.0 requires a versioned Electron build and new_Otrion.exe.
commit=06b0d21b2fd43af8e8b8d363eb8b5bec07a508ed
toolchain=1.88.0
target=i686-pc-windows-msvc

source=$(mktemp -d)
trap 'rm -rf "$source"' EXIT
git init -q "$source"
git -C "$source" config core.autocrlf false
git -C "$source" fetch -q --depth 1 https://github.com/microsoft/inno-updater "$commit"
git -C "$source" checkout -q FETCH_HEAD

node --input-type=module - "$source" <<'NODE'
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const source = process.argv[2];
const { nameLong: name, applicationName } = JSON.parse(readFileSync('product.json', 'utf8'));
const edits = {
  'src/main.rs': [
    // Leave unrelated files in the installation root alone during the legacy directory swap.
    ['if entry_name == update_folder_name {', 'if entry_name == update_folder_name || !root_path.join(update_folder_name).join(entry_name).try_exists()? {'],
    ['"Failed to install Visual Studio Code update.', `"Failed to install ${name} update.`],
    ['message_box(&msg, "Visual Studio Code",', `message_box(&msg, "${name}",`],
    ['"vscode-inno-updater-{:?}.log"', `"${applicationName}-inno-updater-{:?}.log"`],
  ],
  'src/util.rs': [
    ['there are no Visual Studio Code processes', `there are no ${name} processes`],
    ['"Visual Studio Code - Updater"', `"${name} - Updater"`],
  ],
  'src/gui.rs': [
    ['"Visual Studio Code is updating..."', `"${name} is updating..."`],
  ],
  'resources/resources.rc.template': [
    ['CAPTION "Visual Studio Code"', `CAPTION "${name}"`],
    ['"Updating Visual Studio Code..."', `"Updating ${name}..."`],
    ['"CompanyName",      "Microsoft Corporation"', `"CompanyName",      "${name}"`],
    ['"FileDescription",  "VSCode Inno Updater"', `"FileDescription",  "${name} Updater"`],
    ['"LegalCopyright",   "Copyright (C) Microsoft"', `"LegalCopyright",   "Copyright (C) Microsoft Corporation and ${name} contributors"`],
    ['"ProductName",      "Visual Studio Code"', `"ProductName",      "${name}"`],
  ],
  'resources/main.manifest': [
    ['<description>VS Code update helper</description>', `<description>${name} update helper</description>`],
  ],
};
for (const [file, replacements] of Object.entries(edits)) {
  const path = join(source, file);
  let text = readFileSync(path, 'utf8');
  for (const [from, to] of replacements) {
    assert.equal(text.split(from).length, 2, `Expected one ${from} in ${file}`);
    text = text.replace(from, () => to);
  }
  writeFileSync(path, text);
}
NODE
cp resources/win32/code.ico "$source/resources/code.ico"

rustup toolchain install "$toolchain" --profile minimal --target "$target"
(cd "$source" && cargo "+$toolchain" build --release --locked --target "$target")

built="$source/target/$target/release/inno_updater.exe"
if grep -a -q 'Visual Studio Code' "$built"; then
  echo "$built still names Visual Studio Code" >&2
  exit 1
fi
cp "$built" "$updater"
