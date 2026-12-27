import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { atomicWrite, isSensitiveRelativePath, syncDirectory, type PreImageRef } from "../../core/src/index.js";

type FileImage = { path: string; existed: false } |
  { path: string; existed: true; mode: number; sha256: string };
interface RootIdentity { dev: string; ino: string }
interface Manifest { root: RootIdentity; files: FileImage[]; newDirectories: string[] }
const hash = (data: Buffer | string) => crypto.createHash("sha256").update(data).digest("hex");

export function pinRoot(root: string, expected?: RootIdentity): RootIdentity {
  const st = fs.lstatSync(root, { bigint: true });
  const identity = { dev: String(st.dev), ino: String(st.ino) };
  if (!st.isDirectory() || (expected && (expected.dev !== identity.dev || expected.ino !== identity.ino)))
    throw new Error("SYMLINK_ESCAPE: workspace root is not the original directory.");
  return identity;
}

export function readRegular(file: string): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) throw new Error("Unsafe pre-image file.");
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

// Host-side recovery must not follow workspace links, read devices or escape the controlled tree.
function inspectPath(root: string, rel: string, missing?: Set<string>) {
  if (!rel || path.isAbsolute(rel) || path.normalize(rel) !== rel || rel.split("/").some(p =>
    !p || p === ".." || p === "." || p.toLowerCase() === ".git") || isSensitiveRelativePath(rel))
    throw new Error("Invalid pre-image path.");
  let dir = root;
  for (const part of rel.split("/").slice(0, -1)) {
    dir = path.join(dir, part);
    const st = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) throw new Error("SYMLINK_ESCAPE: unsafe pre-image parent.");
    if (!st) missing?.add(path.relative(root, dir));
  }
  const file = path.join(root, rel);
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && !st.isFile()) throw new Error("SYMLINK_ESCAPE: unsafe pre-image target.");
  return { file, st };
}

export function target(root: string, rel: string, missing?: Set<string>) {
  const result = inspectPath(root, rel, missing);
  if (result.st && result.st.nlink !== 1) throw new Error("Unsafe hard link.");
  return result;
}

// SIGKILL between no-clobber publication and staging cleanup can leave two names
// for one inode. Both must be new paths covered by this exact verified manifest.
function rollbackTarget(root: string, item: FileImage, files: FileImage[]) {
  const result = inspectPath(root, item.path);
  const { st } = result;
  if (!st || st.nlink === 1) return result;
  const peer = files.find(f => f.path !== item.path && !f.existed);
  if (!item.existed && st.nlink === 2 && peer && files.length === 2) {
    const other = inspectPath(root, peer.path).st;
    if (other?.dev === st.dev && other.ino === st.ino) return result;
  }
  throw new Error("Unsafe rollback hard link.");
}

export function capturePreImage(dir: string, root: string, seq: number, paths: string[]): PreImageRef {
  const identity = pinRoot(root);
  const manifest = `pre-images/${seq}/manifest.json`;
  const dest = path.dirname(path.join(dir, manifest));
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  syncDirectory(dir);
  syncDirectory(path.dirname(dest));
  const missing = new Set<string>();
  const files = paths.map((rel, i): FileImage => {
    pinRoot(root, identity);
    const { file, st } = target(root, rel, missing);
    if (!st) return { path: rel, existed: false };
    const bytes = readRegular(file);
    atomicWrite(path.join(dest, `${i}.bin`), bytes);
    return { path: rel, existed: true, mode: st.mode & 0o7777, sha256: hash(bytes) };
  });
  const data = JSON.stringify({ root: identity, files, newDirectories: [...missing] });
  atomicWrite(path.join(dir, manifest), data);
  return { manifest, preImageSha256: hash(data) };
}

export function verifyPreImage(dir: string, seq: number, ref?: PreImageRef, root = path.join(dir, "workspace")) {
  if (!ref || ref.manifest !== `pre-images/${seq}/manifest.json`) throw new Error("Missing pre-image reference.");
  const { file } = target(dir, ref.manifest);
  const data = readRegular(file);
  if (hash(data) !== ref.preImageSha256) throw new Error("Pre-image manifest SHA-256 mismatch.");
  const manifest: Manifest = JSON.parse(data.toString());
  if (!manifest.root || !manifest.files.length) throw new Error("Missing pinned pre-image.");
  pinRoot(root, manifest.root);
  const files = manifest.files.map((item, i) => {
    rollbackTarget(root, item, manifest.files);
    if (!item.existed) return item;
    const bytes = readRegular(path.join(path.dirname(file), `${i}.bin`));
    if (hash(bytes) !== item.sha256) throw new Error("Pre-image data SHA-256 mismatch.");
    return { ...item, bytes };
  });
  return { root: manifest.root, files, newDirectories: manifest.newDirectories };
}

export function restorePreImage(root: string, verified: ReturnType<typeof verifyPreImage>): void {
  // Validate all targets and bytes before modifying any path, including multi-file writes.
  pinRoot(root, verified.root);
  for (const item of verified.files) rollbackTarget(root, item, verified.files);
  for (const item of verified.files) {
    pinRoot(root, verified.root);
    const { file, st } = rollbackTarget(root, item, verified.files);
    if (!item.existed) {
      if (!st) continue;
      const fd = fs.openSync(file, fs.constants.O_NOFOLLOW | fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      try {
        if (fs.fstatSync(fd).ino !== st.ino) throw new Error("Rollback target changed.");
        fs.unlinkSync(file);
      } finally { fs.closeSync(fd); }
    } else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${crypto.randomUUID()}.tmp`;
      const fd = fs.openSync(tmp, fs.constants.O_NOFOLLOW | fs.constants.O_WRONLY |
        fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      try {
        fs.writeFileSync(fd, item.bytes);
        fs.fchmodSync(fd, item.mode);
        fs.fsyncSync(fd);
        pinRoot(root, verified.root);
        rollbackTarget(root, item, verified.files);
        fs.renameSync(tmp, file);
      } finally { fs.closeSync(fd); }
    }
    syncDirectory(path.dirname(file));
  }
  for (const rel of verified.newDirectories.slice().reverse()) {
    pinRoot(root, verified.root);
    // Directories were derived from the already verified file paths.
    if (fs.lstatSync(path.join(root, rel), { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Unsafe directory.");
    try { fs.rmdirSync(path.join(root, rel)); }
    catch (err) {
      if (!["ENOENT", "ENOTEMPTY"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
    }
  }
}
