import { access, mkdir, symlink } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const packages = new URL("../../", import.meta.url);
const links = {
  "@paperclipai/plugin-sdk": new URL("plugins/sdk", packages),
  "@types/node": new URL("../cli/node_modules/@types/node", packages),
  "@types/react": new URL("../ui/node_modules/@types/react", packages),
};
for (const [name, source] of Object.entries(links)) {
  await access(source);
  const target = new URL(`node_modules/${name}`, import.meta.url);
  await mkdir(new URL(".", target), { recursive: true });
  await symlink(fileURLToPath(source), target, "dir").catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  await access(target);
}
