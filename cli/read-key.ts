// Reads the API key without it appearing on screen or in the shell's history: from a hidden
// prompt in a terminal, or from stdin when something is piped in.

export async function readKey(): Promise<string> {
  if (process.stdin.isTTY) return askHidden("Paste your API key (it is not shown) and press Enter: ");
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

function askHidden(question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    process.stderr.write(question);
    input.setRawMode(true); // the terminal stops echoing, and hands over every key press
    input.setEncoding("utf8");
    let value = "";
    const finish = () => {
      input.off("data", onData);
      input.setRawMode(false);
      input.pause();
      process.stderr.write("\n");
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") {
          finish();
          return resolve(value);
        }
        if (char === "\u0003") { // Ctrl+C: raw mode hands it over instead of stopping the program
          finish();
          return reject(new Error("Cancelled. Nothing was saved."));
        }
        if (char === "\b" || char === "\u007f") value = value.slice(0, -1);
        else value += char;
      }
    };
    input.on("data", onData);
    input.resume();
  });
}
