#!/bin/bash
set -eu
image=$(realpath "${1:?Pass a PNG path}")
cd "$(dirname "$0")"
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
go build -o "$dir/go" relay.go
cargo build --release --locked --manifest-path rust/Cargo.toml --target-dir "$dir/target"
VR_GO="$dir/go" VR_RUST="$dir/target/release/vr-relay" bun latency.ts "$image"
