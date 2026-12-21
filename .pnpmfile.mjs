// openapi-typescript prints with the TypeScript 5 compiler API, which TypeScript 7 does not
// ship, so it gets its own TypeScript 5 instead of the workspace's TypeScript 7.
export const hooks = {
  readPackage(pkg) {
    if (pkg.name === "openapi-typescript") {
      delete pkg.peerDependencies?.typescript;
      pkg.dependencies = { ...pkg.dependencies, typescript: "5.9.3" };
    }
    return pkg;
  },
};
