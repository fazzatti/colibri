import { Buffer } from "node:buffer";
import { request } from "node:http";
import * as ERROR from "@/env/core/error.ts";

/** Send an encoded transaction query to the owned loopback admin route. @internal */
export function submitHttp(
  port: number,
  query: string,
  timeoutMs: number,
  maxBytes = 1024 ** 2,
): Promise<{ ok: boolean; text(): Promise<string> }> {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname: "127.0.0.1",
      port,
      path: `/tx?${query}`,
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Connection: "close" },
    }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) {
          const error = new ERROR.ADMIN_FAILURE(
            "Core transaction response exceeds its byte limit.",
          );
          reject(error);
          req.destroy(error);
          return;
        }
        chunks.push(chunk);
      });
      response.once("error", reject);
      response.once("end", () => {
        const status = response.statusCode;
        const body = Buffer.concat(chunks).toString("utf8");
        resolve({
          ok: status !== undefined && status >= 200 && status < 300,
          text: () => Promise.resolve(body),
        });
      });
    });
    req.once("error", reject);
    req.end();
  });
}
