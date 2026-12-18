import { formatWithCursor } from "prettier/standalone";
import * as babel from "prettier/plugins/babel";
import * as typescript from "prettier/plugins/typescript";
import * as estree from "prettier/plugins/estree";
import * as html from "prettier/plugins/html";
import * as postcss from "prettier/plugins/postcss";
import * as graphql from "prettier/plugins/graphql";
import type { FormatInput } from "./format";

self.onmessage = async ({ data }: MessageEvent<FormatInput>) => {
  const { source, ...options } = data;
  try {
    const result = await formatWithCursor(source, {
      ...options,
      endOfLine: "lf",
      plugins: [babel, typescript, estree, html, postcss, graphql],
    });
    self.postMessage(result);
  } catch (error) {
    self.postMessage({
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
