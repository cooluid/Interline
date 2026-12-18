/** Only bundled parsers are used. A project's config and plugins never run. */
const parsers = new Map([
  ["js", "babel"],
  ["jsx", "babel"],
  ["mjs", "babel"],
  ["cjs", "babel"],
  ["ts", "typescript"],
  ["tsx", "typescript"],
  ["mts", "typescript"],
  ["cts", "typescript"],
  ["json", "json"],
  ["jsonc", "jsonc"],
  ["json5", "json5"],
  ["css", "css"],
  ["scss", "scss"],
  ["less", "less"],
  ["html", "html"],
  ["htm", "html"],
  ["vue", "vue"],
  ["graphql", "graphql"],
  ["gql", "graphql"],
]);

export function parserFor(path: string) {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const dot = name.lastIndexOf(".");
  return dot < 0 ? undefined : parsers.get(name.slice(dot + 1));
}

export interface FormatInput {
  filepath: string;
  parser: string;
  source: string;
  cursorOffset: number;
  useTabs: boolean;
  tabWidth: number;
}

export interface FormatResult {
  formatted: string;
  cursorOffset: number;
}

/** Each request owns its worker, so cancelling even a large parse releases its memory. */
export function formatSource(input: FormatInput, signal: AbortSignal) {
  const worker = new Worker(new URL("./format-worker.ts", import.meta.url), {
    type: "module",
  });
  return new Promise<FormatResult | undefined>((resolve, reject) => {
    signal.onabort = () => resolve(undefined);
    worker.onmessage = ({
      data,
    }: MessageEvent<FormatResult | { error: string }>) => {
      if ("error" in data) reject(new Error(data.error));
      else resolve(data);
    };
    worker.onerror = (event) => reject(new Error(event.message));
    worker.postMessage(input);
  }).finally(() => {
    worker.terminate();
    signal.onabort = null;
  });
}
