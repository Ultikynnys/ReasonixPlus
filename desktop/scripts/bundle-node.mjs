// Pulls the Node 22 runtime for Windows into desktop/src-tauri/binaries/.
// The Windows installer bundles node.exe alongside the app (see
// tauri.windows.conf.json). Other platforms aren't packaged.
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import https from "node:https";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const NODE_VERSION = "22.23.4";

const here = dirname(fileURLToPath(import.meta.url));
const binDir = join(here, "..", "src-tauri", "binaries");

if (process.platform !== "win32") {
  console.error("Windows-only: run this script on win32 (the release workflow does).");
  process.exit(1);
}

const targetExe = join(binDir, "node.exe");
/** A real node.exe is far larger, so anything below this is an error page or a stub. */
const MIN_BYTES = 1024 * 1024;

if (existsSync(targetExe) && statSync(targetExe).size > MIN_BYTES) {
  const mb = (statSync(targetExe).size / 1024 / 1024).toFixed(1);
  console.log(`${targetExe} already present (${mb} MB) — delete to refetch`);
  process.exit(0);
}

mkdirSync(binDir, { recursive: true });

function follow(url, dest, redirects = 5) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, (res) => {
      const status = res.statusCode ?? 0;
      if (
        (status === 301 || status === 302 || status === 307 || status === 308) &&
        res.headers.location &&
        redirects > 0
      ) {
        res.resume();
        follow(new URL(res.headers.location, url).toString(), dest, redirects - 1).then(
          resolve,
          reject,
        );
        return;
      }
      if (status !== 200) {
        reject(new Error(`HTTP ${status} fetching ${url}`));
        return;
      }
      const file = createWriteStream(dest);
      const total = Number.parseInt(res.headers["content-length"] ?? "0", 10);
      let got = 0;
      let last = 0;
      res.on("data", (chunk) => {
        got += chunk.length;
        if (total && Date.now() - last > 250) {
          process.stdout.write(
            `\r  ${(got / 1024 / 1024).toFixed(1)} / ${(total / 1024 / 1024).toFixed(1)} MB`,
          );
          last = Date.now();
        }
      });
      res.pipe(file);
      file.on("finish", () => file.close((err) => (err ? reject(err) : resolve())));
      file.on("error", reject);
    });
    req.on("error", reject);
  });
}

async function fetchRuntime() {
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  // nodejs.org publishes the same binary the release archive carries, so the
  // runtime is fetched as a file: no archive, and no extractor whose behaviour
  // depends on which shell host happens to be on PATH.
  const url = `https://nodejs.org/dist/v${NODE_VERSION}/win-${arch}/node.exe`;
  const partial = `${targetExe}.part`;

  console.log(`Downloading node ${NODE_VERSION} (win-${arch}) ...`);
  rmSync(partial, { force: true });
  await follow(url, partial);
  process.stdout.write("\n");

  const size = statSync(partial).size;
  if (size <= MIN_BYTES) {
    rmSync(partial, { force: true });
    console.error(`Fetched ${size} bytes from ${url}, which is not a Node binary.`);
    process.exit(1);
  }

  if (existsSync(targetExe)) rmSync(targetExe);
  renameSync(partial, targetExe);
  return size;
}

const bytes = await fetchRuntime();
console.log(`Done: ${targetExe} (${(bytes / 1024 / 1024).toFixed(1)} MB)`);
