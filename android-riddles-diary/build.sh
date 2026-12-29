#!/usr/bin/env bash
# build.sh
# Compiles and signs RiddlesDiary.apk using Android SDK build-tools 34, JDK 21,
# and the official Onyx Boox Pen & EPD SDK (onyxsdk-pen + onyxsdk-device).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

SDK_DIR="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}}"
BUILD_TOOLS="${ANDROID_BUILD_TOOLS:-$SDK_DIR/build-tools/34.0.0}"
PLATFORM_JAR="${ANDROID_PLATFORM_JAR:-$SDK_DIR/platforms/android-34/android.jar}"

AAPT2="$BUILD_TOOLS/aapt2"
D8="$BUILD_TOOLS/d8"
ZIPALIGN="$BUILD_TOOLS/zipalign"
APKSIGNER="$BUILD_TOOLS/apksigner"

JAVAC_BIN="${JAVAC_BIN:-$(command -v javac || true)}"
if [ -z "$JAVAC_BIN" ] && [ -n "${JAVA_HOME:-}" ] && [ -x "$JAVA_HOME/bin/javac" ]; then
  JAVAC_BIN="$JAVA_HOME/bin/javac"
fi
if [ -z "$JAVAC_BIN" ]; then
  for candidate in "$HOME"/.local/jdk/*/bin/javac /usr/lib/jvm/*/bin/javac; do
    if [ -x "$candidate" ]; then
      JAVAC_BIN="$candidate"
    fi
  done
fi
if [ -z "$JAVAC_BIN" ] || [ ! -x "$JAVAC_BIN" ]; then
  echo "ERROR: javac not found" >&2
  exit 1
fi
KEYTOOL_BIN="${KEYTOOL_BIN:-$(dirname "$JAVAC_BIN")/keytool}"

for bin in "$AAPT2" "$D8" "$ZIPALIGN" "$APKSIGNER" "$JAVAC_BIN" "$KEYTOOL_BIN"; do
  if [ ! -x "$bin" ]; then
    echo "ERROR: Required build tool not found or executable: $bin" >&2
    exit 1
  fi
done
if [ ! -f "$PLATFORM_JAR" ]; then
  echo "ERROR: Android platform jar not found: $PLATFORM_JAR" >&2
  exit 1
fi

# Cache & extract official Onyx Boox Pen & Device SDK + minimal runtime deps
ONYX_CACHE="$REPO_ROOT/.cache/onyx-sdk"
ONYX_AARS="$ONYX_CACHE/aars"
ONYX_JARS="$ONYX_CACHE/jars"
ONYX_JNI="$ONYX_CACHE/jni/arm64-v8a"
mkdir -p "$ONYX_AARS" "$ONYX_JARS" "$ONYX_JNI"

fetch_cached() {
  local url="$1"
  local dest="$2"
  if [ ! -s "$dest" ]; then
    echo "[RiddlesDiary] Fetching $(basename "$dest")..."
    curl -fsSL "$url" -o "$dest.tmp"
    mv "$dest.tmp" "$dest"
  fi
}

extract_aar_jar() {
  local aar="$1"
  local jar_name="$2"
  local out_jar="$ONYX_JARS/$jar_name"
  if [ ! -s "$out_jar" ] || [ "$aar" -nt "$out_jar" ]; then
    python3 - "$aar" "$out_jar" <<'PY'
import io, struct, sys, zipfile

def strip_method_parameters(data):
    if len(data) < 10 or data[:4] != b"\xCA\xFE\xBA\xBE":
        return data
    pos = 8
    cp_count = struct.unpack_from(">H", data, pos)[0]
    pos += 2
    utf8 = {}
    i = 1
    while i < cp_count:
        tag = data[pos]
        pos += 1
        if tag == 1:
            ln = struct.unpack_from(">H", data, pos)[0]
            pos += 2
            utf8[i] = data[pos:pos + ln]
            pos += ln
        elif tag in (7, 8, 16, 19, 20):
            pos += 2
        elif tag in (3, 4, 9, 10, 11, 12, 17, 18):
            pos += 4
        elif tag in (5, 6):
            pos += 8
            i += 1
        elif tag == 15:
            pos += 3
        else:
            return data
        i += 1

    out = bytearray(data[:pos])
    # access_flags, this_class, super_class
    out.extend(data[pos:pos + 6])
    pos += 6
    # interfaces
    if_count = struct.unpack_from(">H", data, pos)[0]
    out.extend(data[pos:pos + 2 + if_count * 2])
    pos += 2 + if_count * 2

    def copy_members(drop_mp):
        nonlocal pos
        cnt = struct.unpack_from(">H", data, pos)[0]
        out.extend(data[pos:pos + 2])
        pos += 2
        for _ in range(cnt):
            out.extend(data[pos:pos + 6])
            pos += 6
            acnt = struct.unpack_from(">H", data, pos)[0]
            pos += 2
            kept = []
            for _ in range(acnt):
                aname_idx, alen = struct.unpack_from(">HI", data, pos)
                chunk = data[pos:pos + 6 + alen]
                pos += 6 + alen
                if drop_mp and utf8.get(aname_idx) == b"MethodParameters":
                    continue
                kept.append(chunk)
            out.extend(struct.pack(">H", len(kept)))
            for ch in kept:
                out.extend(ch)

    copy_members(False)  # fields
    copy_members(True)   # methods
    out.extend(data[pos:])
    return bytes(out)

with zipfile.ZipFile(sys.argv[1], "r") as zf:
    raw_jar = zf.read("classes.jar")
with zipfile.ZipFile(io.BytesIO(raw_jar), "r") as zin, zipfile.ZipFile(sys.argv[2], "w", zipfile.ZIP_DEFLATED) as zout:
    for item in zin.infolist():
        content = zin.read(item.filename)
        if item.filename.endswith(".class"):
            content = strip_method_parameters(content)
        zout.writestr(item, content)
PY
  fi
}

BOOX_MAVEN="http://repo.boox.com/repository/maven-public"
CENTRAL_MAVEN="https://repo1.maven.org/maven2"

fetch_cached "$BOOX_MAVEN/com/onyx/android/sdk/onyxsdk-pen/1.5.9/onyxsdk-pen-1.5.9.aar" "$ONYX_AARS/onyxsdk-pen-1.5.9.aar"
fetch_cached "$BOOX_MAVEN/com/onyx/android/sdk/onyxsdk-device/1.3.7/onyxsdk-device-1.3.7.aar" "$ONYX_AARS/onyxsdk-device-1.3.7.aar"
fetch_cached "$BOOX_MAVEN/com/onyx/android/sdk/onyxsdk-base/1.8.10/onyxsdk-base-1.8.10.aar" "$ONYX_AARS/onyxsdk-base-1.8.10.aar"
fetch_cached "$BOOX_MAVEN/com/onyx/android/sdk/onyxsdk-baselite/1.1.2/onyxsdk-baselite-1.1.2.aar" "$ONYX_AARS/onyxsdk-baselite-1.1.2.aar"
fetch_cached "$BOOX_MAVEN/com/onyx/android/sdk/onyxsdk-penbrush/1.1.2/onyxsdk-penbrush-1.1.2.aar" "$ONYX_AARS/onyxsdk-penbrush-1.1.2.aar"
fetch_cached "$BOOX_MAVEN/com/onyx/android/sdk/onyxsdk-geometry/1.1.8/onyxsdk-geometry-1.1.8.aar" "$ONYX_AARS/onyxsdk-geometry-1.1.8.aar"

fetch_cached "$CENTRAL_MAVEN/org/jetbrains/kotlin/kotlin-stdlib/2.0.21/kotlin-stdlib-2.0.21.jar" "$ONYX_JARS/kotlin-stdlib-2.0.21.jar"
fetch_cached "$CENTRAL_MAVEN/io/reactivex/rxjava2/rxjava/2.1.13/rxjava-2.1.13.jar" "$ONYX_JARS/rxjava-2.1.13.jar"
fetch_cached "$CENTRAL_MAVEN/io/reactivex/rxjava2/rxandroid/2.1.0/rxandroid-2.1.0.aar" "$ONYX_AARS/rxandroid-2.1.0.aar"
fetch_cached "$CENTRAL_MAVEN/org/reactivestreams/reactive-streams/1.0.2/reactive-streams-1.0.2.jar" "$ONYX_JARS/reactive-streams-1.0.2.jar"
fetch_cached "$CENTRAL_MAVEN/com/alibaba/fastjson2/fastjson2/2.0.48.android8/fastjson2-2.0.48.android8.jar" "$ONYX_JARS/fastjson2-2.0.48.android8.jar"
fetch_cached "$CENTRAL_MAVEN/org/greenrobot/eventbus/3.0.0/eventbus-3.0.0.jar" "$ONYX_JARS/eventbus-3.0.0.jar"
GOOGLE_MAVEN="https://dl.google.com/dl/android/maven2"
fetch_cached "$GOOGLE_MAVEN/androidx/annotation/annotation/1.0.0/annotation-1.0.0.jar" "$ONYX_JARS/annotation-1.0.0.jar"

extract_aar_jar "$ONYX_AARS/onyxsdk-pen-1.5.9.aar" "onyxsdk-pen-1.5.9.jar"
extract_aar_jar "$ONYX_AARS/onyxsdk-device-1.3.7.aar" "onyxsdk-device-1.3.7.jar"
extract_aar_jar "$ONYX_AARS/onyxsdk-base-1.8.10.aar" "onyxsdk-base-1.8.10.jar"
extract_aar_jar "$ONYX_AARS/onyxsdk-baselite-1.1.2.aar" "onyxsdk-baselite-1.1.2.jar"
extract_aar_jar "$ONYX_AARS/onyxsdk-penbrush-1.1.2.aar" "onyxsdk-penbrush-1.1.2.jar"
extract_aar_jar "$ONYX_AARS/onyxsdk-geometry-1.1.8.aar" "onyxsdk-geometry-1.1.8.jar"
extract_aar_jar "$ONYX_AARS/rxandroid-2.1.0.aar" "rxandroid-2.1.0.jar"

if [ ! -s "$ONYX_JNI/libonyx_pen_touch_reader.so" ] || [ ! -s "$ONYX_JNI/libc++_shared.so" ]; then
  python3 - "$ONYX_AARS/onyxsdk-pen-1.5.9.aar" "$ONYX_JNI" <<'PY'
import os, sys, zipfile
aar_path, out_dir = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(aar_path, "r") as zf:
    for name in zf.namelist():
        if name.startswith("jni/arm64-v8a/") and name.endswith(".so"):
            dest = os.path.join(out_dir, os.path.basename(name))
            with open(dest, "wb") as f:
                f.write(zf.read(name))
PY
fi

mapfile -t SDK_JARS < <(find "$ONYX_JARS" -maxdepth 1 -name '*.jar' | sort)
SDK_CP="$(IFS=:; echo "${SDK_JARS[*]}")"

VERSION="$(tr -d '[:space:]' < "$SCRIPT_DIR/VERSION")"
MANIFEST_VERSION_CODE="$(grep -oE 'android:versionCode="[0-9]+"' "$SCRIPT_DIR/AndroidManifest.xml" | head -n 1 | grep -oE '[0-9]+' || true)"
VERSION_CODE="${VERSION_CODE:-${MANIFEST_VERSION_CODE:-1}}"

CLUSTER_DIR="$REPO_ROOT/.cluster"
mkdir -p "$CLUSTER_DIR"
chmod 700 "$CLUSTER_DIR"
KEYSTORE="$CLUSTER_DIR/cluster-keystore.jks"
KEYSTORE_PASS_FILE="$CLUSTER_DIR/keystore.pass"
if [ -n "${BRIDGE_KEYSTORE_PASS:-}" ]; then
  KS_PASS="$BRIDGE_KEYSTORE_PASS"
elif [ -f "$KEYSTORE_PASS_FILE" ]; then
  KS_PASS="$(tr -d '[:space:]' < "$KEYSTORE_PASS_FILE")"
elif [ -f "$KEYSTORE" ]; then
  KS_PASS="clusterbridge"
else
  KS_PASS="$(openssl rand -hex 24 2>/dev/null || head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  printf '%s\n' "$KS_PASS" > "$KEYSTORE_PASS_FILE"
  chmod 600 "$KEYSTORE_PASS_FILE"
fi
KS_ALIAS="clusterbridge"

if [ ! -f "$KEYSTORE" ]; then
  "$KEYTOOL_BIN" -genkeypair -v \
    -keystore "$KEYSTORE" \
    -storepass "$KS_PASS" \
    -keypass "$KS_PASS" \
    -alias "$KS_ALIAS" \
    -keyalg RSA \
    -keysize 2048 \
    -validity 10000 \
    -dname "CN=ClusterBridge, OU=AndroidCluster, O=AndroidCluster, L=Local, ST=NA, C=US" >/dev/null 2>&1
  chmod 600 "$KEYSTORE"
fi

BUILD_DIR="$SCRIPT_DIR/build"
rm -rf "$BUILD_DIR"
mkdir -p "$BUILD_DIR/gen" "$BUILD_DIR/classes" "$BUILD_DIR/dex"

echo "[RiddlesDiary] Compiling resources (aapt2)..."
"$AAPT2" compile --dir "$SCRIPT_DIR/res" -o "$BUILD_DIR/compiled_res.zip"
"$AAPT2" link \
  -I "$PLATFORM_JAR" \
  --manifest "$SCRIPT_DIR/AndroidManifest.xml" \
  --min-sdk-version 28 \
  --target-sdk-version 34 \
  --version-code "$VERSION_CODE" \
  --version-name "$VERSION" \
  --java "$BUILD_DIR/gen" \
  -o "$BUILD_DIR/unaligned.unsigned.apk" \
  "$BUILD_DIR/compiled_res.zip"

echo "[RiddlesDiary] Compiling Java sources (Java 11 bytecode + Onyx Pen SDK)..."
mapfile -t JAVA_FILES < <(find "$BUILD_DIR/gen" "$SCRIPT_DIR/src" -name '*.java' | sort)
"$JAVAC_BIN" \
  -source 11 -target 11 \
  -Xlint:-options \
  -classpath "$PLATFORM_JAR:$SDK_CP" \
  -d "$BUILD_DIR/classes" \
  "${JAVA_FILES[@]}"

echo "[RiddlesDiary] Dexing bytecode (d8)..."
mapfile -t CLASS_FILES < <(find "$BUILD_DIR/classes" -name '*.class' | sort)
"$D8" \
  --lib "$PLATFORM_JAR" \
  --min-api 28 \
  --output "$BUILD_DIR/dex" \
  "${CLASS_FILES[@]}" \
  "${SDK_JARS[@]}"

echo "[RiddlesDiary] Packaging, aligning, and signing APK..."
cp "$BUILD_DIR/unaligned.unsigned.apk" "$BUILD_DIR/app-with-dex.apk"
python3 - "$BUILD_DIR/app-with-dex.apk" "$BUILD_DIR/dex" "$ONYX_JNI" <<'PY'
import glob, os, sys, zipfile
apk_path, dex_dir, jni_dir = sys.argv[1], sys.argv[2], sys.argv[3]
with zipfile.ZipFile(apk_path, "a", compression=zipfile.ZIP_DEFLATED) as zf:
    for dex in sorted(glob.glob(os.path.join(dex_dir, "classes*.dex"))):
        zf.write(dex, os.path.basename(dex))
    for so in sorted(glob.glob(os.path.join(jni_dir, "*.so"))):
        zf.write(so, "lib/arm64-v8a/" + os.path.basename(so), compress_type=zipfile.ZIP_STORED)
PY

"$ZIPALIGN" -f -p 4 "$BUILD_DIR/app-with-dex.apk" "$BUILD_DIR/app-aligned.apk"
"$APKSIGNER" sign \
  --ks "$KEYSTORE" \
  --ks-pass "pass:$KS_PASS" \
  --key-pass "pass:$KS_PASS" \
  --ks-key-alias "$KS_ALIAS" \
  --out "$BUILD_DIR/RiddlesDiary.apk" \
  "$BUILD_DIR/app-aligned.apk"

"$APKSIGNER" verify "$BUILD_DIR/RiddlesDiary.apk"

DATA_APK_DIR="$HOME/.cluster/data/riddles-diary"
if [ -d "$DATA_APK_DIR" ]; then
  cp "$BUILD_DIR/RiddlesDiary.apk" "$DATA_APK_DIR/RiddlesDiary.apk"
fi

echo "[RiddlesDiary] Built: $BUILD_DIR/RiddlesDiary.apk (v$VERSION, code=$VERSION_CODE)"
