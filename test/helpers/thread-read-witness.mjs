// Preloaded with `node --import` into a server under test: every directory read under <home>/data/threads appends a
// line to INBOX_TEST_WITNESS, so a test can tell whether the server got as far as reading its threads.
import fs from "node:fs";
import path from "node:path";

const witness = process.env.INBOX_TEST_WITNESS;
const threads = path.join(process.env.OMO_INBOX_HOME ?? "", "data", "threads");
const { readdirSync, appendFileSync } = fs;
fs.readdirSync = (dir, ...rest) => {
	if (witness && path.resolve(String(dir)).startsWith(threads)) appendFileSync(witness, `${dir}\n`);
	return readdirSync(dir, ...rest);
};
