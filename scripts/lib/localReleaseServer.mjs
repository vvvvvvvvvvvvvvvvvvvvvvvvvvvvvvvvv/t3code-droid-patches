import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import { sha256File } from "./catalog.mjs";
import { buildFeedEntry } from "./release.mjs";

export async function startLocalReleaseServer({ archive, manifest }) {
  const archivePath = NodePath.resolve(archive);
  const archiveName = `t3-${manifest.version}-linux-x64.tar.gz`;
  if (NodePath.basename(archivePath) !== archiveName) {
    throw new Error(`archive ${NodePath.basename(archivePath)} does not match manifest version ${manifest.version}`);
  }
  const archiveSha = sha256File(archivePath);
  if (manifest.archive?.sha256 !== undefined && manifest.archive.sha256 !== archiveSha) {
    throw new Error("archive SHA-256 does not match the release manifest");
  }
  const feedEntry = buildFeedEntry(manifest);
  const requests = [];
  const server = NodeHttp.createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    requests.push(pathname);
    let segments;
    try {
      segments = pathname.split("/").filter(Boolean).map(decodeURIComponent);
    } catch {
      response.writeHead(400).end();
      return;
    }
    if (
      segments.length === 2 &&
      segments[0] === "droid-patch-feed" &&
      segments[1] === `${manifest.channel}.json`
    ) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(`${JSON.stringify(feedEntry, null, 2)}\n`);
      return;
    }
    if (segments.length === 2 && segments[0] === `v${manifest.version}`) {
      const asset = segments[1];
      if (asset === "droid-patch-manifest.json" || asset === "manifest.json") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(`${JSON.stringify(manifest, null, 2)}\n`);
        return;
      }
      if (asset === "SHA256SUMS") {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end(`${archiveSha}  ${archiveName}\n`);
        return;
      }
      if (asset === archiveName) {
        response.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(NodeFS.statSync(archivePath).size),
        });
        NodeFS.createReadStream(archivePath).pipe(response);
        return;
      }
    }
    response.writeHead(404, { "content-type": "text/plain" });
    response.end("not found\n");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : undefined;
  if (port === undefined) throw new Error("could not bind local release server");
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
