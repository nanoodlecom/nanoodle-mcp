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
