#!/usr/bin/env bash
# build-firecracker-rootfs.sh — Build minimal rootfs + kernel for Firecracker sandbox
#
# Produces:
#   artifacts/firecracker/rootfs.ext4  (128 MB, Alpine + its Node.js package)
#   artifacts/firecracker/vmlinux     (~40 MB, uncompressed kernel)
#
# Requirements: docker (builds inside container for reproducibility)
#
# Usage:
#   ./scripts/build-firecracker-rootfs.sh
#   FIRECRACKER_ROOTFS_SIZE=256M ./scripts/build-firecracker-rootfs.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ARTIFACTS_DIR="$PROJECT_ROOT/artifacts/firecracker"
ROOTFS_SIZE="${FIRECRACKER_ROOTFS_SIZE:-128M}"
# The Alpine release decides the Node.js version: 3.25 ships Node 26.
ALPINE_VERSION="${FIRECRACKER_ALPINE_VERSION:-3.25}"
KERNEL_VERSION="${FIRECRACKER_KERNEL_VERSION:-6.1.102}"

mkdir -p "$ARTIFACTS_DIR"

echo "==> Building Firecracker rootfs (Alpine $ALPINE_VERSION + Node.js)"
echo "    Rootfs size: $ROOTFS_SIZE"
echo "    Output: $ARTIFACTS_DIR/"

# ── Stage 1: Build rootfs via Docker ──────────────────────────────────────────

ROOTFS_IMG="$ARTIFACTS_DIR/rootfs.ext4"

docker run --rm \
  -v "$ARTIFACTS_DIR:/output" \
  "alpine:$ALPINE_VERSION" \
  sh -c "
set -e

# Install tools
apk add --no-cache e2fsprogs nodejs

# Install minimal Alpine base
# This runs in Alpine's sh, which has no {a,b} expansion. /task is here because the VM
# gets this image read-only, so overlay-init cannot create its mount point.
for dir in bin sbin lib usr/bin usr/sbin usr/lib etc proc sys dev tmp run var task; do
  mkdir -p /rootfs/\$dir
done

# Copy busybox + core utilities
cp /bin/busybox /rootfs/bin/
for cmd in sh ash ls cat echo mkdir rm cp mv ln mount umount; do
  ln -s busybox /rootfs/bin/\$cmd
done

# Copy node
cp \$(which node) /rootfs/usr/bin/node
# Copy required shared libraries
for lib in \$(ldd \$(which node) | grep '=>' | awk '{print \$3}'); do
  cp -L \"\$lib\" /rootfs/usr/lib/
done
cp -L /lib/ld-musl-*.so.1 /rootfs/lib/
chroot /rootfs /usr/bin/node --version

# Create overlay-init script (Firecracker boot target)
cat > /rootfs/sbin/overlay-init << 'INITEOF'
#!/bin/sh
mount -t proc proc /proc
mount -t sysfs sys /sys
# The kernel may have mounted this one already
mount -t devtmpfs dev /dev 2>/dev/null

# Mount task drive (second virtio block device)
mkdir -p /task
mount /dev/vdb /task 2>/dev/null || true

# Execute task script if present
if [ -f /task/task.mjs ]; then
  /usr/bin/node /task/task.mjs
fi

# End the VM: Firecracker exits when the guest reboots, and has no power-off. The console
# carries the output of the task, so the kernel must not announce the reboot on it.
echo 0 > /proc/sys/kernel/printk
/bin/busybox reboot -f
INITEOF
chmod +x /rootfs/sbin/overlay-init

# Create minimal /etc files
echo 'root:x:0:0:root:/root:/bin/sh' > /rootfs/etc/passwd
echo 'root:x:0:' > /rootfs/etc/group
echo 'nameserver 8.8.8.8' > /rootfs/etc/resolv.conf

# Create the ext4 image from the tree; -d needs neither a loop device nor privileges
rm -f /output/rootfs.ext4
mkfs.ext4 -q -d /rootfs /output/rootfs.ext4 $ROOTFS_SIZE
echo 'Rootfs built successfully'
"

echo "==> Rootfs: $(du -h "$ROOTFS_IMG" | cut -f1) $ROOTFS_IMG"

# ── Stage 2: Extract kernel ──────────────────────────────────────────────────

VMLINUX="$ARTIFACTS_DIR/vmlinux"

if [ ! -f "$VMLINUX" ]; then
  echo "==> Downloading Firecracker-compatible kernel $KERNEL_VERSION"
  KERNEL_URL="https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/v1.11/x86_64/vmlinux-${KERNEL_VERSION}"

  # Under another name until it is complete: the next run keeps a vmlinux that exists
  if command -v curl >/dev/null 2>&1; then
    { curl -fsSL "$KERNEL_URL" -o "$VMLINUX.part" && mv "$VMLINUX.part" "$VMLINUX"; } || {
      echo "    Kernel download failed. Build manually or provide vmlinux path."
      echo "    See: https://github.com/firecracker-microvm/firecracker/blob/main/docs/rootfs-and-kernel-setup.md"
    }
  elif command -v wget >/dev/null 2>&1; then
    { wget -q "$KERNEL_URL" -O "$VMLINUX.part" && mv "$VMLINUX.part" "$VMLINUX"; } || {
      echo "    Kernel download failed."
    }
  fi
  rm -f "$VMLINUX.part"
fi

if [ -f "$VMLINUX" ]; then
  echo "==> Kernel: $(du -h "$VMLINUX" | cut -f1) $VMLINUX"
else
  echo "==> Kernel: not downloaded (provide manually)"
fi

echo ""
echo "==> Done. Configure SecureYeoman:"
echo "    SECUREYEOMAN_FIRECRACKER_KERNEL_PATH=$VMLINUX"
echo "    SECUREYEOMAN_FIRECRACKER_ROOTFS_PATH=$ROOTFS_IMG"
