const client = document.getElementById("connect-client");
const command = document.getElementById("cmd");
const copy = document.getElementById("copy-cmd");
const help = document.querySelector("#connect .form-help");
const instructions = help.textContent;
let resetTimer;

function syncCommand() {
  clearTimeout(resetTimer);
  command.textContent = client.selectedOptions[0].dataset.command;
  copy.textContent = "Copy";
  help.textContent = instructions;
}
client.addEventListener("change", syncCommand);
window.addEventListener("pageshow", syncCommand);
copy.addEventListener("click", async () => {
  const text = command.textContent;
  try {
    await navigator.clipboard.writeText(text);
    if (command.textContent !== text) return;
    copy.textContent = "Copied";
    help.textContent = client.value === "url" ? "Endpoint copied." : "Command copied.";
    clearTimeout(resetTimer);
    resetTimer = setTimeout(syncCommand, 1800);
  } catch {
    if (command.textContent !== text) return;
    help.textContent = "Copy unavailable. Select the text above and copy it manually.";
  }
});

const estimate = document.getElementById("copy-estimate");
if (estimate) {
  const request = document.getElementById("estimate-text");
  const note = document.getElementById("estimate-help");
  const hint = note.textContent;
  let timer;
  estimate.hidden = false;
  estimate.addEventListener("click", async () => {
    clearTimeout(timer);
    try {
      await navigator.clipboard.writeText(request.textContent);
      estimate.textContent = "Copied";
      note.textContent = "Paste the request into your connected agent to check the price.";
      timer = setTimeout(() => {
        estimate.textContent = "Copy request";
        note.textContent = hint;
      }, 3000);
    } catch {
      estimate.textContent = "Copy request";
      note.textContent = "Copy unavailable. Select the request above and copy it manually.";
      window.getSelection()?.selectAllChildren(request);
    }
  });
}
