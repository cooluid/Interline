import { t } from "./i18n";

const isWindows = navigator.platform.startsWith("Win");

/** A path in a folder of the project, "" being its top. */
export const inFolder = (folder: string, name: string) =>
  folder ? folder + "/" + name : name;

/** The folder a path is in: "" for the top of the project. */
export const folderOf = (path: string) =>
  path.slice(0, Math.max(path.lastIndexOf("/"), 0));

/** A typed name with `/` between folders, as the tree writes paths, Windows' `\` included. */
export const typedName = (name: string) =>
  isWindows ? name.trim().replace(/\\/g, "/") : name.trim();

/**
 * Says why a new file can't have a name, judged by the files the app knows of. The backend
 * has the last word: it refuses to replace anything, whatever this says.
 */
export function nameChecker(known: Iterable<string>) {
  const files = new Set(known);
  let folders: Set<string> | undefined;
  const isFolder = (path: string) => {
    if (!folders) {
      folders = new Set();
      for (const file of files)
        for (let slash = file.indexOf("/"); slash > 0;) {
          folders.add(file.slice(0, slash));
          slash = file.indexOf("/", slash + 1);
        }
    }
    return folders.has(path);
  };

  return (folder: string, name: string): string | undefined => {
    const parts = name.split("/");
    if (parts.some((part) => !part)) return t("newFile.emptyPart");
    if (parts.some((part) => part === "." || part === ".."))
      return t("newFile.dots");
    if (parts.some((part) => part.toLowerCase() === ".git"))
      return t("newFile.git");
    const path = inFolder(folder, name);
    for (let slash = path.indexOf("/"); slash > 0;) {
      const above = path.slice(0, slash);
      if (files.has(above)) return t("newFile.notFolder", { name: above });
      slash = path.indexOf("/", slash + 1);
    }
    if (files.has(path)) return t("newFile.fileExists", { name });
    if (isFolder(path)) return t("newFile.folderExists", { name });
  };
}
