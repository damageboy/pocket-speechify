#!/usr/bin/env bash
set -euo pipefail
version=6.5.438
dest=public/pdfjs
[[ -f "$dest/.version-$version" && -f "$dest/web/local.html" ]] && exit 0
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
curl --fail --location --retry 3 -o "$stage/dist.zip" "https://github.com/mozilla/pdf.js/releases/download/v$version/pdfjs-$version-dist.zip"
echo "fcbe9ba21d9911843e3502adc178a7f549a524a4055f887bedc942e5490c6ba1  $stage/dist.zip" | shasum -a 256 -c -
unzip -q "$stage/dist.zip" -d "$stage/viewer" -x '*.map' 'web/compressed.tracemonkey-pldi-09.pdf'
sed 's|<script src="viewer.mjs"|<script type="module" src="/pdf-player.js"></script>\
  <script src="viewer.mjs"|' "$stage/viewer/web/viewer.html" > "$stage/patched.html"
grep -q '/pdf-player.js' "$stage/patched.html"
mv "$stage/patched.html" "$stage/viewer/web/viewer.html"
# Only the file-origin entry point may read local PDFs. Keep the viewer
# reachable from web pages on PDF.js's original connection policy.
sed "s/connect-src \* blob: data:;/connect-src 'self' file: blob: data:;/" \
  "$stage/viewer/web/viewer.html" > "$stage/viewer/web/local.html"
grep -q "connect-src 'self' file:" "$stage/viewer/web/local.html"
touch "$stage/viewer/.version-$version"
rm -rf "$dest"
mv "$stage/viewer" "$dest"
