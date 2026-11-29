import { MemoryStore } from "../../scripts/memory_lib.mjs";
import { makeItem, makeProposal } from "./helpers.mjs";

const [dataRoot, project, index] = process.argv.slice(2);
const store = new MemoryStore(dataRoot);
const result = store.apply(makeProposal(project, makeItem(`parallel-${index}`, `Parallel ${index}`)));
process.stdout.write(JSON.stringify(result));
