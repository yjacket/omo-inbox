// Preloaded with `node --import` into a server under test: every directory read under <home>/data/threads appends a
// line `<pid> <dir>` to INBOX_TEST_WITNESS, so a test can tell which servers got as far as reading their threads.
import fs from "node:fs";
import path from "node:path";

const witness = process.env.INBOX_TEST_WITNESS;
const threads = path.join(process.env.OMO_INBOX_HOME ?? "", "data", "threads");
const { readdirSync, appendFileSync } = fs;
fs.readdirSync = (dir, ...rest) => {
	if (witness && path.resolve(String(dir)).startsWith(threads)) appendFileSync(witness, `${process.pid} ${dir}\n`);
	return readdirSync(dir, ...rest);
};
