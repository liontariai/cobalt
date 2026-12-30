import { build } from "bun";
import fs from "fs";
import path from "path";

const corsSource = fs.readFileSync(
    path.join(import.meta.dir, "src/cors.ts"),
    "utf8",
);
const sdkSource = fs.readFileSync(
    path.join(import.meta.dir, "src/sdk.ts"),
    "utf8",
);

// esm output
await build({
    entrypoints: ["./src/index.ts"],
    external: Object.keys(require("./package.json").dependencies).concat([
        "graphql",
        "graphql-sse",
        "@graphql-tools/schema",
    ]),
    define: {
        __COBALT_CORS_SOURCE__: JSON.stringify(corsSource),
        __COBALT_SDK_SOURCE__: JSON.stringify(sdkSource),
    },
    outdir: "./dist/esm",
    format: "esm",
    target: "bun",
    sourcemap: "inline",
}).then((output) => {
    // write "#!/usr/bin/env bun" to the top of the file
    const file = path.join(output.outputs[0].path);
    const content = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, "#!/usr/bin/env bun\n" + content);
    console.log("Bundled successfully");
});
