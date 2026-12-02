import fs from "node:fs";
import { compileTypst } from "../src/compiler";
import { parseRmdWithIds } from "../src/rmd/parse";
import { astToTemplateData } from "../src/rmd/typst";
import { listTemplates } from "../src/templates";

const src = fs.readFileSync("fixtures/sample.rmd", "utf8");
const { ast, issues } = parseRmdWithIds(src);
console.log("issues", issues);
for (const t of listTemplates()) {
  try {
    const r = await compileTypst({ template: t, data: astToTemplateData(ast), formats: ["png"] });
    fs.writeFileSync(
      `/private/tmp/claude-501/-Users-outcome-code-head-hunter/c4dbdd3b-eda1-4288-909f-41ea869035f9/scratchpad/${t.name}.pdf`,
      r.pdf,
    );
    if (r.png?.[0])
      fs.writeFileSync(
        `/private/tmp/claude-501/-Users-outcome-code-head-hunter/c4dbdd3b-eda1-4288-909f-41ea869035f9/scratchpad/${t.name}.png`,
        r.png[0],
      );
    console.log(t.name, "pages", r.pages, "markers", r.markers.length, "ms", r.ms);
  } catch (e) {
    console.log(t.name, "ERROR", (e as Error).message, (e as { stderr?: string }).stderr?.slice(0, 600));
  }
}
