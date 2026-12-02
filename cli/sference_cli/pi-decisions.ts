import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  const { baseUrl, models } = JSON.parse(process.env.SFERENCE_PI_MODEL_CATALOG!);
  const systemOne = builtinProviders().find(provider => provider.id === "typesafe")?.classify;
  if (!systemOne) throw new Error("Sference decisions require Pi with System One classifier support.");

  pi.registerProvider("sference", {
    baseUrl,
    api: "openai-responses",
    models,
    classifiers: { "typesafe-system-one": { classify: systemOne } },
  });
}
