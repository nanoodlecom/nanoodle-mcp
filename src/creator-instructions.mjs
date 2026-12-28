export const creatorMediaPrivacy = "Some providers need a temporary HTTPS link to your media. Anyone with that link can read the file during the run.";

export function creatorDataInstructions(record) {
  const kinds = Object.values(record.schema?.properties || {}).map(field => field["x-nanoodle-kind"]).filter(Boolean);
  return [
    ...(kinds.length ? ["Send uploads as typed base64 data URLs. Images, audio, video and self-contained GLB models also accept public HTTPS URLs without credentials, queries or fragments. Documents must be inline UTF-8 TXT, Markdown or CSV. " + creatorMediaPrivacy] : []),
    ...(record.endpointOrigins?.length ? [
      `This recipe may send inputs and workflow outputs to ${record.endpointOrigins.join(", ")}. These services may bill separately. Show these destinations to the user and get explicit approval before calling run_workflow. Only after approval, include _accept_endpoints: true on run_workflow and its paid resume. Omit it from price_workflow.`,
    ] : []),
  ];
}

/** Payment and execution instructions for any agent using a hosted workflow. */
export function creatorAgentInstructions(record) {
  const inputs = Object.fromEntries(Object.entries(record.schema.properties).map(([key, field]) => [key,
    field["x-nanoodle-kind"] ? `<${field["x-nanoodle-kind"]} data URL>` : field.enum?.[0] || `User's ${key.replace(/_/g, " ")}`]));
  return [
    `Run the Nanoodle workflow ${JSON.stringify(record.name)}.`,
    `Remote MCP server: ${record.mcpUrl}`,
    `Tool: run_workflow. Free pricing tool: price_workflow.`,
    ...creatorDataInstructions(record),
    `Map the user's request to the named inputs. For example, call price_workflow with ${JSON.stringify({ ...inputs, _pay_with: "near" })}`,
    `Call run_workflow for a quote. Pay its exact NEAR or USDC amount from an authorized funded wallet, or show the wallet payment link for the user to approve. Never execute a second payment as a retry.`,
    `Monitor payment.watchUrl (SSE) or payment.statusUrl?wait=1. Once paid, immediately call run_workflow again with identical inputs plus _payment_id: payment.paymentId. Do not ask the user to pay again or create another quote as a retry.`,
    `For an expired quote with checkingPayment:true, keep monitoring the same paymentId until done:true. Confirm a submitted transfer using its original transaction hash and sender.`,
    `Request an SSE result stream with a progressToken to follow workflow steps. Reconnect using the same paymentId if disconnected. Show the final media or text to the user.`,
    `Nanoodle returns unused execution funds to the paying wallet in the same asset. ${record.author ? "Successful runs send the collected 20% fee on actual model cost to the workflow's embedded Nano author address. A run that finishes without a file it paid for collects no fee." : "No creator payout is configured for this workflow; execution still requires payment."}`,
    `Full input schema and payment instructions: ${record.url}/llms.txt`,
  ].join("\n\n");
}
