// The composer and both POST endpoints must agree on the file-task boundary.
export function isCsv(file: Pick<File, "name" | "type">) {
  return /\.csv$/i.test(file.name.trimEnd()) || file.type.split(";", 1)[0]?.trim().toLowerCase() === "text/csv";
}
