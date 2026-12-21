// Hash a static release tree without publishing its contents or absolute paths.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

export async function artifactDigest(root) {
  const tree = createHash("sha256");
  let files = 0;
  async function visit(path, relative) {
    const stat = await lstat(path);
    if (stat.isDirectory()) {
      for (const name of (await readdir(path)).sort()) {
        await visit(join(path, name), relative ? relative + "/" + name : name);
      }
      return;
    }
    if (!stat.isFile() || !relative) throw new Error("Expected regular release files: " + path);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    tree.update(JSON.stringify([relative, hash.digest("hex")]) + "\n");
    files++;
  }
  await visit(root, "");
  if (!files) throw new Error("Empty release tree");
  return { format: "sorane-tree-v1", files, sha256: tree.digest("hex") };
}
