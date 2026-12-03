import { LanguageDescription } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import type { Extension } from "@codemirror/state";

/**
 * Files CodeMirror's catalogue does not recognise by name, read as the closest language it
 * has. Checked after the catalogue, so `nginx.conf` stays Nginx.
 */
const aliases: [RegExp, string][] = [
  [/^Dockerfile\.|\.dockerfile$/i, "Dockerfile"],
  [/^(GNU)?makefile$|\.mk$/i, "Shell"],
  [/^\.\w*ignore$/, "Shell"],
  [/^\.(bash|zsh)(rc|_profile|env)$|^\.(z|bash_)?profile$/, "Shell"],
  [/^\.env(\..+)?$/, "Properties files"],
  [
    /^\.(editorconfig|npmrc|gitconfig|gitattributes|gitmodules)$/,
    "Properties files",
  ],
  [/\.(conf|cfg)$/, "Properties files"],
  [/^(Cargo|poetry|uv)\.lock$/, "TOML"],
  [/\.(jsonc|json5)$/, "JavaScript"],
  [/\.(svelte|astro)$/, "HTML"],
  [/\.mdx$/, "Markdown"],
  [/^(Brewfile|Podfile|Fastfile|Vagrantfile)$/, "Ruby"],
];

/** A language by a name or alias, as fenced code names it (`js`, `python`, `sh`). */
export function languageNamed(name: string) {
  return (
    LanguageDescription.matchLanguageName(languages, name, true) ?? undefined
  );
}

/** The language of a file, judged by its name; undefined for plain text. */
export function describe(path: string): LanguageDescription | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const known = LanguageDescription.matchFilename(languages, name);
  if (known) return known;
  const alias = aliases.find(([pattern]) => pattern.test(name))?.[1];
  return alias
    ? languages.find((language) => language.name === alias)
    : undefined;
}

/** Highlighting and editing support for a file, loaded only when first needed. */
export async function languageSupport(path: string): Promise<Extension> {
  const language = describe(path);
  if (!language) return [];
  try {
    // Fenced code in Markdown is highlighted in its own language.
    if (language.name === "Markdown") {
      const { markdown } = await import("@codemirror/lang-markdown");
      return markdown({ codeLanguages: languages });
    }
    return await language.load();
  } catch {
    // Plain text is better than no editor if a language fails to load.
    return [];
  }
}
