// Adapta's image generation runs through the same chat stream as text: a text model
// orchestrates its built-in `generateImage` tool, and `modelImageSettings.modelAi`
// selects the actual image model. This registry lists the image catalog keys from
// Adapta's web picker (mapped to the wire enum in ADAPTA_IMAGE_MODEL_KEYS).
export const ADAPTA_IMAGE_MODEL_KEYS: Record<string, string> = {
  "one-image": "ONE_IMAGE",
  "one-creative": "ONE_CREATIVE",
  "flux-2-max": "FLUX_PRO",
  "flux-kontext-pro": "FLUX_KONTEXT",
  "flux-3-image": "FLUX_3_IMAGE",
  "flux-3-image-klein": "FLUX_3_IMAGE_KLEIN",
  "grok-imagine": "GROK_IMAGINE",
  "grok-imagine-2": "GROK_IMAGINE_2",
  "stable-diffusion-xl": "STABLE_DIFFUSION",
  "recraft-v3": "RECRAFT_V3",
  "recraft-v4.1": "RECRAFT_V4_1",
  "imagen-4.0": "IMAGEN_40",
  "gpt-image-2": "GPT_IMAGE_2",
  "gpt-image-2.5-sunburst": "GPT_IMAGE_2_5_SUNBURST",
  "gpt-image-2.5-flare": "GPT_IMAGE_2_5_FLARE",
  "gpt-image-1.5": "GPT_IMAGE_1_5",
  seedream: "SEEDREAM",
  "nano-banana": "NANO_BANANA",
  "nano-banana-pro": "NANO_BANANA_PRO",
  "nano-banana-2-lite": "NANO_BANANA_2_LITE",
  "minimax-image-01": "MINIMAX_IMAGE_01",
  "gemini-flash-image": "GEMINI_FLASH_IMAGE",
};

const ADAPTA_IMAGE_MODEL_NAMES: Record<string, string> = {
  "one-image": "ONE Image",
  "one-creative": "One Creative",
  "flux-2-max": "Flux 2 Max",
  "flux-kontext-pro": "Flux Kontext Pro",
  "flux-3-image": "Flux 3 Image",
  "flux-3-image-klein": "Flux 3 Klein",
  "grok-imagine": "Grok Imagine",
  "grok-imagine-2": "Grok Imagine 2",
  "stable-diffusion-xl": "Stable Diffusion XL",
  "recraft-v3": "Recraft V3",
  "recraft-v4.1": "Recraft V4.1",
  "imagen-4.0": "Imagen 4.0",
  "gpt-image-2": "GPT Image 2",
  "gpt-image-2.5-sunburst": "GPT Image 2.5 Sunburst",
  "gpt-image-2.5-flare": "GPT Image 2.5 Flare",
  "gpt-image-1.5": "GPT Image 1.5",
  seedream: "Seedream",
  "nano-banana": "Nano Banana",
  "nano-banana-pro": "Nano Banana Pro",
  "nano-banana-2-lite": "Nano Banana 2 Lite",
  "minimax-image-01": "Minimax Image 01",
  "gemini-flash-image": "Gemini Flash Image",
};

export const ADAPTA_WEB_IMAGE_PROVIDER = {
  id: "adapta-web",
  alias: "adp-web",
  // Adapta's v2 stream endpoint accepts `mandatoryTools` / `modelImageSettings`.
  baseUrl: "https://agent.adapta.one/api/chat/stream/v2",
  authType: "apikey",
  // Cookie-backed web session: keep image ids out of bare-model resolution so they
  // cannot hijack an existing unprefixed alias (e.g. `nano-banana`).
  authHeader: "cookie",
  format: "adapta-image",
  models: Object.keys(ADAPTA_IMAGE_MODEL_KEYS).map((id) => ({
    id,
    name: `${ADAPTA_IMAGE_MODEL_NAMES[id]} (via Adapta)`,
    inputModalities: ["text"],
    description: "Image generation through Adapta's built-in generateImage tool.",
  })),
  supportedSizes: ["1024x1024", "1536x1024", "1024x1536", "1792x1024", "1024x1792"],
  exposeInProviderCatalog: true,
};
