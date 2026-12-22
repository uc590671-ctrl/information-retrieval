#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
project="$PWD"
name="RAG 问答.app"
version=$(node -p 'require("./package.json").version')
stage=$(mktemp -d "${TMPDIR:-/tmp}/doc-rag.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
app="$stage/payload/$name"
resources="$app/Contents/Resources"
mkdir -p "$stage/web" "$app/Contents/MacOS" "$resources" "$stage/AppIcon.iconset" out
cp macos/Info.plist "$app/Contents/"
info="$app/Contents/Info.plist"
plutil -insert CFBundleShortVersionString -string "$version" "$info"
if [[ "${1:-}" == --installer ]]; then
  if [[ "$(uname -m)" != arm64 || "$(node -p 'process.arch')" != arm64 ]]; then
    echo "请使用 Apple 芯片 Mac 和 arm64 版 Node.js 构建安装包。" >&2
    exit 1
  fi
  # The Homebrew node executable depends on libraries outside the app.
  # Pin the official self-contained build and its published SHA-256.
  runtime="node-v26.5.0-darwin-arm64"
  checksum="ee920559aaa2391569cff4d737e3b83963430e3a14dedd91bfe0ff53171b5af9"
  archive="node_modules/.cache/doc-rag/$runtime.tar.gz"
  if [[ ! -f "$archive" ]]; then
    mkdir -p "$(dirname "$archive")"
    curl -fLsS --retry 2 "https://nodejs.org/dist/v26.5.0/$runtime.tar.gz" -o "$stage/node.tar.gz"
    echo "$checksum  $stage/node.tar.gz" | shasum -a 256 -c -
    mv "$stage/node.tar.gz" "$archive"
  fi
  echo "$checksum  $archive" | shasum -a 256 -c -
  tar -xzf "$archive" -C "$stage" "$runtime/bin/node" "$runtime/LICENSE"
  mv "$stage/$runtime/bin/node" "$app/Contents/MacOS/node"
  mv "$stage/$runtime/LICENSE" "$resources/Node-LICENSE.txt"
  plutil -replace CFBundleIdentifier -string local.docrag.standalone "$info"
  plutil -insert LSMinimumSystemVersion -string 14.0 "$info"
else
  # Keep the existing project-linked developer app separate from the installer.
  plutil -insert ProjectDirectory -string "$project" "$info"
  plutil -insert NodeExecutable -string "$(command -v node)" "$info"
fi

# A standalone Next build normally copies .env. Build from a clean staging
# directory so credentials, uploads and the live dev cache never enter it.
cp -R src package.json package-lock.json tsconfig.json "$stage/web/"
if [[ -d public ]]; then cp -R public "$stage/web/"; fi
cp next.config.ts "$stage/web/project.config.ts"
cat > "$stage/web/next.config.ts" <<'CONFIG'
import config from "./project.config";
export default {
  ...config,
  output: "standalone",
  // pdf.js loads the native canvas binding and PDF worker dynamically.
  outputFileTracingIncludes: {
    "/*": [
      "node_modules/@napi-rs/canvas*/**/*",
      "node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs",
    ],
  },
};
CONFIG
mkdir "$stage/web/node_modules"
cp -cR node_modules/* "$stage/web/node_modules/"
(
  cd "$stage/web"
  export NEXT_TELEMETRY_DISABLED=1
  node node_modules/next/dist/bin/next build
  mv .next/standalone "$resources/server"
  cp -R .next/static "$resources/server/.next/"
  if [[ -d public ]]; then cp -R public "$resources/server/"; fi
)
cp macos/launch.cjs "$resources/server/"

node - "$stage/AppIcon.iconset" <<'JS'
const sharp = require("sharp");
const dir = process.argv[2];
for (const size of [16, 32, 128, 256, 512]) {
  for (const scale of [1, 2]) {
    const pixels = size * scale;
    sharp("src/app/icon.svg", { density: 1152 })
      .resize(pixels, pixels)
      .toFile(`${dir}/icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`);
  }
}
JS
iconutil -c icns "$stage/AppIcon.iconset" -o "$resources/AppIcon.icns"
swiftc -target "$(uname -m)-apple-macosx14.0" -swift-version 6 -O \
  -module-cache-path "$stage/swift-cache" macos/main.swift -o "$app/Contents/MacOS/DocRAG"
# Installer-owned files must be readable by every local user.
chmod -R a+rX "$app"
codesign --force --sign - "$app"
codesign --verify --deep --strict "$app"

if [[ "${1:-}" == --installer ]]; then
  package="RAG 问答-$version-arm64.pkg"
  pkgbuild --analyze --root "$stage/payload" "$stage/components.plist"
  plutil -replace 0.BundleIsRelocatable -bool NO "$stage/components.plist"
  plutil -replace 0.BundleOverwriteAction -string upgrade "$stage/components.plist"
  pkgbuild --root "$stage/payload" --component-plist "$stage/components.plist" \
    --identifier local.docrag.standalone --version "$version" --install-location /Applications \
    --min-os-version 14.0 --compression latest "$stage/DocRAG.pkg"
  productbuild --distribution macos/Distribution.xml --package-path "$stage" \
    --resources macos/installer "$stage/$package"
  mv "$stage/$package" "out/$package"
  echo "已生成 $project/out/$package"
  exit 0
fi

if [[ -e "out/$name" ]]; then
  if [[ -L "out/$name" || "$(plutil -extract CFBundleIdentifier raw "out/$name/Contents/Info.plist")" != "local.docrag.desktop" ]]; then
    echo "out/$name 已被其他应用占用。" >&2
    exit 1
  fi
  mv "out/$name" "$stage/previous.app"
fi
mv "$app" out/
echo "已生成 $project/out/$name"
