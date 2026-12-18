"use client";

import Image from "next/image";
import {
  useEffect,
  useState,
  useSyncExternalStore,
  type InputHTMLAttributes
} from "react";
import { useAuth } from "@lib/auth/AuthProvider";
import { useApiKey } from "@lib/auth/useApiKey";
import { effectiveDoc, type ApiDoc, type DocParam, type DocPlayground } from "@lib/docs";
import { Icon, type IconName } from "@components/dashboard/icons";
import ApiPreview, { previewStateKey } from "@components/docs/ApiPreview";
import {
  peekPreviewState,
  previewEntry,
  recallExampleValues,
  usePreviewState
} from "@lib/previewState";

const SAMPLE_VALUES: Record<string, string> = {
  url: "https://exemplo.com/conteudo",
  query: "gatos fofos",
  audioUrl: "https://exemplo.com/audio.mp3",
  avatarUrl: "https://exemplo.com/avatar.png",
  bgUrl: "https://exemplo.com/fundo.jpg",
  username: "Fulano",
  title: "Bem-vindo!",
  subtitle: "Seja bem-vindo ao nosso grupo",
  text: "Orbit API",
  type: "video",
  platform: "youtube",
  language: "auto",
  effect: "glow",
  position: "center",
  textColor: "#ffffff",
  backgroundColor: "#0f172a",
  fontSize: "48",
  duration: "3",
  fps: "12",
  format: "png",
  size: "512"
};

type PlaygroundPosition = "left" | "center" | "right";

interface PlaygroundValues {
  username: string;
  title: string;
  subtitle: string;
  avatarUrl: string;
  bgUrl: string;
  text: string;
  backgroundColor: string;
  textColor: string;
  position: PlaygroundPosition;
  effect: string;
  fontSize: string;
  duration: string;
  fps: string;
}

type PlaygroundKind = DocPlayground;

const EFFECT_OPTIONS = ["pulse", "wave", "typing", "rainbow", "glow", "zoomin"];

const COLOR_OPTIONS = [
  "#ffffff",
  "#000000",
  "#16a34a",
  "#2563eb",
  "#dc2626",
  "#ea580c",
  "#eab308",
  "#ec4899",
  "#22d3ee",
  "#0f172a"
];

const ALIGNMENTS: { label: string; value: PlaygroundPosition; icon: IconName }[] = [
  { label: "Alinhar à esquerda", value: "left", icon: "alignLeft" },
  { label: "Centralizar", value: "center", icon: "alignCenter" },
  { label: "Alinhar à direita", value: "right", icon: "alignRight" }
];

function isCanvasPlayground(kind?: PlaygroundKind): kind is "welcome" | "goodbye" {
  return kind === "welcome" || kind === "goodbye";
}

function isStickerPlayground(
  kind?: PlaygroundKind
): kind is "ttp" | "attp" | "brat" | "abrat" {
  return kind === "ttp" || kind === "attp" || kind === "brat" || kind === "abrat";
}

function sampleValue(param: DocParam): string {
  const sample = SAMPLE_VALUES[param.name];

  if (sample) return sample;
  if (param.type === "link") return "https://exemplo.com";
  if (param.type === "number") return "1";

  return "valor";
}

function playgroundDefaults(kind: PlaygroundKind, username: string): PlaygroundValues {
  const canvas = isCanvasPlayground(kind);
  const plainSticker = kind === "ttp" || kind === "attp";

  return {
    username: canvas ? username : "",
    title: kind === "welcome" ? "Bem-vindo!" : canvas ? "Até logo!" : "",
    subtitle:
      kind === "welcome"
        ? "Seja bem-vindo ao nosso grupo"
        : canvas
          ? "Sentiremos sua falta!"
          : "",
    avatarUrl: "",
    bgUrl: "",
    text: canvas ? "" : plainSticker ? "Orbit API" : "Nem judas mentiu tanto assim",
    backgroundColor: plainSticker ? "#0f172a" : "#ffffff",
    textColor: plainSticker ? "#ffffff" : "#000000",
    position: canvas || plainSticker ? "center" : "left",
    effect: kind === "abrat" ? "zoomin" : "pulse",
    fontSize: "72",
    duration: "3",
    fps: "12"
  };
}

function buildPreviewUrl(kind: PlaygroundKind, values: PlaygroundValues): string {
  const params = new URLSearchParams();

  if (isCanvasPlayground(kind)) {
    params.set("username", values.username.trim() || "Orbit");

    if (values.title.trim()) params.set("title", values.title.trim());
    if (values.subtitle.trim()) params.set("subtitle", values.subtitle.trim());
    if (values.avatarUrl.trim()) params.set("avatarUrl", values.avatarUrl.trim());
    if (values.bgUrl.trim()) params.set("bgUrl", values.bgUrl.trim());
    params.set("preview", "docs");
    params.set("_ts", String(Date.now()));

    return `/api/canvas/${kind}?${params.toString()}`;
  }

  params.set("text", values.text.trim() || "Orbit API");
  params.set("backgroundColor", values.backgroundColor);
  params.set("textColor", values.textColor);
  params.set("position", values.position);
  const animated = kind === "attp" || kind === "abrat";
  if (animated && values.effect.trim()) params.set("effect", values.effect.trim());
  if (values.fontSize.trim()) params.set("fontSize", values.fontSize.trim());
  if (animated && values.duration.trim()) params.set("duration", values.duration.trim());
  if (animated && values.fps.trim()) params.set("fps", values.fps.trim());
  params.set("preview", "docs");
  params.set("_ts", String(Date.now()));

  return `/api/sticker/${kind}?${params.toString()}`;
}

function isBinaryResponse(path: string): boolean {
  return path.startsWith("/api/canvas") || path.startsWith("/api/sticker") || path === "/api/utility/to-gif";
}

function buildExample(
  doc: ApiDoc,
  origin: string,
  token: string,
  values?: PlaygroundValues,
  // Estado atual dos campos do playground: o exemplo acompanha o que
  // a pessoa preencheu, em todos os recursos, não só no catálogo.
  previewValues?: Record<string, string> | null
): string {
  // Modo por nome: recurso com link e nome alternativos (Spotify)
  // e o link limpo no formulário — o exemplo segue pelo nome e não
  // inventa um link genérico para acompanhar.
  const nameMode = Boolean(
    previewValues &&
      "url" in previewValues &&
      "name" in previewValues &&
      !previewValues.url?.trim()
  );
  const fieldValue = (param: DocParam): string | null => {
    if (nameMode && param.name === "url") return null;
    if (previewValues && param.name in previewValues) {
      const current = previewValues[param.name]?.trim() ?? "";
      if (current) return current;
      if (nameMode && param.name === "name") {
        return doc.example?.name ?? "Shape of You";
      }
      // Campo obrigatório limpo: o exemplo volta ao valor real do
      // catálogo deste recurso, nunca a um endereço genérico.
      return param.required
        ? (doc.example?.[param.name] ?? sampleValue(param))
        : null;
    }
    const example = doc.example?.[param.name];
    return example ?? (param.required ? sampleValue(param) : null);
  };
  const jsonField = (name: string, value: string): string => {
    const param = doc.params.find((entry) => entry.name === name);
    return param?.type === "number" && value.trim() !== "" && Number.isFinite(Number(value))
      ? `      ${name}: ${Number(value)}`
      : `      ${name}: ${JSON.stringify(value)}`;
  };
  const base = (origin || "https://sua-api.com").replace(/\/+$/, "");
  const method = doc.params.some((param) => param.type === "file")
    ? "POST"
    : doc.method.includes("GET")
      ? "GET"
      : "POST";
  const query = new URLSearchParams();

  if (values) {
    if (isCanvasPlayground(doc.playground)) {
      query.set("username", values.username.trim() || "Orbit");
      if (values.title.trim()) query.set("title", values.title.trim());
      if (values.subtitle.trim()) query.set("subtitle", values.subtitle.trim());
      if (values.avatarUrl.trim()) query.set("avatarUrl", values.avatarUrl.trim());
      if (values.bgUrl.trim()) query.set("bgUrl", values.bgUrl.trim());
    } else if (isStickerPlayground(doc.playground)) {
      query.set("text", values.text.trim() || "Orbit API");
      query.set("backgroundColor", values.backgroundColor);
      query.set("textColor", values.textColor);
      query.set("position", values.position);
      const animated = doc.playground === "attp" || doc.playground === "abrat";
      if (animated && values.effect.trim()) query.set("effect", values.effect.trim());
      if (values.fontSize.trim()) query.set("fontSize", values.fontSize.trim());
      if (animated && values.duration.trim()) query.set("duration", values.duration.trim());
      if (animated && values.fps.trim()) query.set("fps", values.fps.trim());
    }
  } else {
    for (const param of doc.params) {
      if (param.type === "header" || param.name === "apikey" || param.name === "token" || param.type === "file") continue;
      const value = fieldValue(param);
      if (value) query.set(param.name, value);
    }
  }

  const queryString = query.toString();
  // POST leva os campos no corpo: repetir na URL duplicava o parâmetro.
  const url = `${base}${doc.path}${doc.method.includes("GET") && queryString ? `?${queryString}` : ""}`;
  const responseType = isBinaryResponse(doc.path) ? "blob" : "json";

  if (doc.preview === "jobs") {
    const current = previewValues ?? {};
    const kind = current.kind || "download";
    const creation: string[] =
      kind === "transcription" || kind === "audio-summary"
        ? [
            "const body = new FormData();",
            `body.append("type", ${JSON.stringify(kind)});`,
            'body.append("file", fileInput.files[0]);',
            ...(current.language ? [`body.append("language", ${JSON.stringify(current.language)});`] : []),
            ...(kind === "audio-summary" && current.style
              ? [`body.append("style", ${JSON.stringify(current.style)});`]
              : []),
            ...(kind === "audio-summary" && current.length
              ? [`body.append("length", ${JSON.stringify(current.length)});`]
              : []),
            "const created = await fetch(",
            `  "${url}",`,
            "  {",
            '    method: "POST",',
            `    headers: { "x-apikey": \`${token}\` },`,
            "    body",
            "  }",
            ");"
          ]
        : [
            "const created = await fetch(",
            `  "${url}",`,
            "  {",
            '    method: "POST",',
            "    headers: {",
            '      "Content-Type": "application/json",',
            `      "x-apikey": \`${token}\``,
            "    },",
            "    body: JSON.stringify({",
            ...(kind === "image"
              ? [
                  '      type: "image",',
                  `      prompt: ${JSON.stringify(current.prompt || "Uma cidade futurista ao pôr do sol, arte digital")},`,
                  ...(current.width ? [`      width: ${Number(current.width) || 1024},`] : []),
                  ...(current.height ? [`      height: ${Number(current.height) || 1024},`] : []),
                  ...(current.seed ? [`      seed: ${Number(current.seed) || 0},`] : []),
                  ...(current.model ? [`      model: ${JSON.stringify(current.model)},`] : [])
                ]
              : [
                  '      type: "download",',
                  `      platform: ${JSON.stringify(current.platform || "play_audio")},`,
                  ...(current.url ? [`      url: ${JSON.stringify(current.url)},`] : []),
                  // Sem link, Spotify e Play seguem pelo nome: com o
                  // nome também limpo, o exemplo mostra o modo por
                  // nome com um nome de exemplo, sem link inventado.
                  ...(current.name && (!current.url || current.platform === "spotify")
                    ? [`      name: ${JSON.stringify(current.name)},`]
                    : !current.url &&
                        (current.platform === "spotify" ||
                          current.platform?.startsWith("play_"))
                      ? ['      name: "Shape of You",']
                      : []),
                  ...(current.mediaType ? [`      mediaType: ${JSON.stringify(current.mediaType)},`] : []),
                  ...(current.quality ? [`      quality: ${JSON.stringify(current.quality)},`] : [])
                ]),
            "    }),",
            "  }",
            ");"
          ];
    return [
      "// Criar o trabalho (só esta chamada consome request):",
      ...creation,
      "const { job } = await created.json(); // 202, estado real na fila",
      "",
      "// Consultar o andamento (não consome request):",
      `const status = await fetch(\`${base}/api/jobs/\${job.id}\`, {`,
      `  headers: { "x-apikey": \`${token}\` }`,
      "});",
      "const current = (await status.json()).job;",
      "// current.status: queued, running, succeeded, failed,",
      "// cancelled ou expired. Em succeeded, current.result traz a mídia.",
      "",
      "// Listar os seus trabalhos e cancelar um deles:",
      `await fetch("${base}/api/jobs?limit=20", {`,
      `  headers: { "x-apikey": \`${token}\` }`,
      "});",
      `await fetch(\`${base}/api/jobs/\${job.id}\`, {`,
      '  method: "DELETE",',
      `  headers: { "x-apikey": \`${token}\` }`,
      "});"
    ].join("\n");
  }

  if (doc.preview === "image-generation") {
    const prompt =
      previewValues?.prompt?.trim() ||
      doc.example?.prompt ||
      "Uma cidade futurista ao pôr do sol, arte digital";
    const width = Number(previewValues?.width) || 1024;
    const height = Number(previewValues?.height) || 1024;
    const seed = previewValues?.seed?.trim();
    const model = previewValues?.model?.trim();
    return [
      "const response = await fetch(",
      `  "${url}",`,
      "  {",
      '    method: "POST",',
      "    headers: {",
      '      "Content-Type": "application/json",',
      `      "x-apikey": \`${token}\``,
      "    },",
      "    body: JSON.stringify({",
      `      prompt: ${JSON.stringify(prompt)},`,
      `      width: ${width},`,
      `      height: ${height}${seed || model ? "," : ""}`,
      ...(seed ? [`      seed: ${Number(seed) || 0}${model ? "," : ""}`] : []),
      ...(model ? [`      model: ${JSON.stringify(model)}`] : []),
      "    }),",
      "  }",
      ");",
      "",
      "const data = await response.json();",
      "console.log(data); // { success: true, imageUrl: \"...\", width, height, seed }",
      "// A imagem vem pronta na mesma resposta; não há consulta de status."
    ].join("\n");
  }

  if (method === "POST") {
    const hasFileParam = doc.params.some((param) => param.type === "file");

    if (!hasFileParam) {
      // POST JSON (ex.: resumir texto): o corpo é JSON, não FormData.
      const bodyFields: Record<string, string> = {};
      for (const param of doc.params) {
        if (param.type === "header" || param.name === "apikey" || param.name === "token" || param.type === "file") continue;
        const value = fieldValue(param);
        if (value) bodyFields[param.name] = value;
      }
      const bodyLines = Object.entries(bodyFields)
        .map(([name, value]) => jsonField(name, value))
        .join(",\n");
      return [
        "const response = await fetch(",
        `  "${url}",`,
        "  {",
        '    method: "POST",',
        "    headers: {",
        '      "Content-Type": "application/json",',
        `      "x-apikey": \`${token}\``,
        "    },",
        "    body: JSON.stringify({",
        bodyLines,
        "    }),",
        "  }",
        ");",
        "",
        `const data = await response.${responseType}();`,
        "console.log(data);"
      ].join("\n");
    }

    const extraFields = doc.params
      .filter((param) => param.type !== "header" && param.type !== "file" && param.name !== "apikey" && param.name !== "token")
      .flatMap((param) => {
        const value = fieldValue(param);
        return value
          ? [`body.append(${JSON.stringify(param.name)}, ${JSON.stringify(value)});`]
          : [];
      });
    return [
      "const body = new FormData();",
      'body.append("file", fileInput.files[0]);',
      ...extraFields,
      "",
      "const response = await fetch(",
      `  "${url}",`,
      "  {",
      '    method: "POST",',
      "    headers: {",
      `      "x-apikey": \`${token}\``,
      "    },",
      "    body",
      "  }",
      ");",
      "",
      `const data = await response.${responseType}();`,
      "console.log(data);"
    ].join("\n");
  }

  return [
    "const response = await fetch(",
    `  "${url}",`,
    "  {",
    "    headers: {",
    `      "x-apikey": \`${token}\``,
    "    }",
    "  }",
    ");",
    "",
    `const data = await response.${responseType}();`,
    "console.log(data);"
  ].join("\n");
}

function maskToken(token: string): string {
  return "*".repeat(Math.min(Math.max(token.length, 16), 32));
}

function subscribeToOrigin(): () => void {
  return () => undefined;
}

function getOriginSnapshot(): string {
  return window.location.origin;
}

function getServerOriginSnapshot(): string {
  return "";
}

function useBrowserOrigin(): string {
  return useSyncExternalStore(
    subscribeToOrigin,
    getOriginSnapshot,
    getServerOriginSnapshot
  );
}

function methodClass(method: string): string {
  if (method.includes("GET") && method.includes("POST")) {
    return "border-violet-500/20 bg-violet-500/10 text-violet-300";
  }

  if (method.includes("POST")) {
    return "border-sky-500/20 bg-sky-500/10 text-sky-300";
  }

  return "border-emerald-500/20 bg-emerald-500/10 text-emerald-300";
}

interface FieldProps extends InputHTMLAttributes<HTMLInputElement> {
  label: string;
}

function Field({ label, ...props }: FieldProps) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-xs font-medium text-zinc-500">{label}</span>
      <input
        {...props}
        className="h-11 w-full rounded-xl border border-white/[0.08] bg-[#0c0c0e] px-3 text-sm text-white outline-none transition placeholder:text-zinc-600 focus:border-white/20"
      />
    </label>
  );
}

interface ColorPickerProps {
  label: string;
  value: string;
  onChange: (color: string) => void;
}

function ColorPicker({ label, value, onChange }: ColorPickerProps) {
  return (
    <div>
      <span className="mb-2 block text-xs font-medium text-zinc-500">{label}</span>
      <div className="flex flex-wrap gap-2">
        {COLOR_OPTIONS.map((color) => {
          const selected = value.toLowerCase() === color;

          return (
            <button
              key={color}
              type="button"
              onClick={() => onChange(color)}
              aria-label={`Selecionar cor ${color}`}
              aria-pressed={selected}
              className={`h-8 w-8 rounded-full border transition ${
                selected
                  ? "border-white ring-2 ring-white/70 ring-offset-2 ring-offset-[#151517]"
                  : "border-white/15 hover:scale-105"
              }`}
              style={{ backgroundColor: color }}
            />
          );
        })}
      </div>
    </div>
  );
}

export default function ApiDocView({
  doc: baseDoc,
  initialVariantId
}: {
  doc: ApiDoc;
  initialVariantId?: string;
}) {
  // Tipo escolhido lembrado ao navegar e voltar pelo menu (sem o
  // parâmetro na URL); endereço com tipo explícito sempre manda.
  const variantKey = `doc-variant:${baseDoc.slug.join("/")}`;
  const [variantId, setVariantId] = useState<string | undefined>(
    () =>
      initialVariantId ??
      peekPreviewState<{ variantId?: string }>(variantKey)?.variantId
  );
  const doc = effectiveDoc(baseDoc, variantId);
  const { user } = useAuth();
  const { apiKey } = useApiKey();
  const browserOrigin = useBrowserOrigin();
  const origin = process.env.NEXT_PUBLIC_API_URL || browserOrigin;
  const [revealedToken, setRevealedToken] = useState(false);
  const [copied, setCopied] = useState(false);
  // Exemplo já nasce acompanhando o formulário preservado da prévia.
  const [previewValues, setPreviewValues] = useState<Record<string, string> | null>(
    () => recallExampleValues(previewStateKey(doc))
  );

  const defaultUsername = user?.name?.trim() || user?.email?.split("@")[0] || "Orbit";
  // Formulário e resultado de canvas/sticker no registro da prévia:
  // navegar e voltar mantém os campos e a imagem gerada.
  const [playground, updatePlayground] = usePreviewState(
    `playground:${baseDoc.slug.join("/")}:${doc.variantId ?? ""}`,
    () => ({
      values: playgroundDefaults(doc.playground ?? "welcome", defaultUsername),
      previewSrc: null as string | null,
      previewLoading: Boolean(doc.playground),
      previewError: false,
      playgroundError: null as string | null,
      started: false
    })
  );
  const { values, previewSrc, previewLoading, previewError, playgroundError } =
    playground;
  const setValues = (
    next: PlaygroundValues | ((current: PlaygroundValues) => PlaygroundValues)
  ) =>
    updatePlayground((current) => ({
      values: typeof next === "function" ? next(current.values) : next
    }));
  const setPreviewSrc = (previewSrc: string | null) =>
    updatePlayground({ previewSrc });
  const setPreviewLoading = (previewLoading: boolean) =>
    updatePlayground({ previewLoading });
  const setPreviewError = (previewError: boolean) =>
    updatePlayground({ previewError });
  const setPlaygroundError = (playgroundError: string | null) =>
    updatePlayground({ playgroundError });

  useEffect(() => {
    if (!doc.playground || playground.started) return;

    const defaults = playgroundDefaults(doc.playground, defaultUsername);
    updatePlayground({
      started: true,
      previewError: false,
      previewLoading: true,
      previewSrc: buildPreviewUrl(doc.playground, defaults)
    });
    // Só a primeira abertura gera a prévia automática; voltar para a
    // página mostra a que já estava na tela.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.playground, playground.started]);

  const stickerPreview = isStickerPlayground(doc.playground);
  const canGenerate = doc.playground
    ? isCanvasPlayground(doc.playground)
      ? Boolean(values.username.trim())
      : Boolean(values.text.trim())
    : false;
  const previewAspect = stickerPreview ? "aspect-square" : "aspect-[8/3]";
  const previewWidth = stickerPreview ? 512 : 800;
  const previewHeight = stickerPreview ? 512 : 300;

  const token = apiKey ?? "SUA_API_KEY";
  const tokenForDisplay = revealedToken || !apiKey ? token : maskToken(token);
  const exampleValues = doc.playground ? values : undefined;
  const code = buildExample(doc, origin, tokenForDisplay, exampleValues, previewValues);
  const copyCode = buildExample(doc, origin, token, exampleValues, previewValues);
  const fullPath = `${origin.replace(/\/+$/, "")}${doc.path}` || doc.path;

  function changeVariant(nextVariantId: string) {
    if (nextVariantId === doc.variantId) return;
    setVariantId(nextVariantId);
    previewEntry<{ variantId?: string }>(variantKey, () => ({})).set({
      variantId: nextVariantId
    });

    const url = new URL(window.location.href);
    url.searchParams.set("tipo", nextVariantId);
    window.history.replaceState(null, "", url);

    // Cada tipo tem seu formulário preservado; o exemplo acompanha
    // o tipo escolhido, não volta ao catálogo.
    const nextDoc = effectiveDoc(baseDoc, nextVariantId);
    setPreviewValues(recallExampleValues(previewStateKey(nextDoc)));
  }

  function updateValue<K extends keyof PlaygroundValues>(
    field: K,
    value: PlaygroundValues[K]
  ) {
    setPlaygroundError(null);
    setValues((current) => ({ ...current, [field]: value }));
  }

  function generatePreview() {
    if (!doc.playground || !canGenerate) return;

    // Fora da faixa é aviso simples com o valor digitado mantido na
    // tela: nada de trocar o número em silêncio nem gerar outra coisa.
    const animated = doc.playground === "attp" || doc.playground === "abrat";
    const numericChecks: { value: string; label: string; min: number; max: number; integer?: boolean }[] =
      isStickerPlayground(doc.playground)
        ? [
            { value: values.fontSize, label: "O tamanho da fonte", min: 16, max: 110, integer: true },
            ...(animated
              ? [
                  { value: values.duration, label: "A duração", min: 1, max: 8 },
                  { value: values.fps, label: "Os quadros por segundo", min: 5, max: 20, integer: true }
                ]
              : [])
          ]
        : [];
    for (const check of numericChecks) {
      const raw = check.value.trim();
      if (!raw) continue;
      const parsed = Number(raw);
      if (!Number.isFinite(parsed) || (check.integer && !Number.isInteger(parsed)) || parsed < check.min || parsed > check.max) {
        setPlaygroundError(`${check.label} deve estar entre ${check.min} e ${check.max}. Confira o valor digitado.`);
        return;
      }
    }

    setPlaygroundError(null);
    setPreviewError(false);
    setPreviewLoading(true);
    setPreviewSrc(buildPreviewUrl(doc.playground, values));
  }

  function copyExample() {
    navigator.clipboard
      .writeText(copyCode)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 2000);
      })
      .catch(() => undefined);
  }

  return (
    <div className="space-y-5">
      <nav
        aria-label="Breadcrumb"
        className="flex items-center gap-2 px-1 text-[13px] text-zinc-500"
      >
        <span>{doc.section}</span>
        <Icon name="chevron" className="h-3.5 w-3.5 text-zinc-600" />
        <span className="text-zinc-300">{doc.title}</span>
      </nav>

      <section className="rounded-2xl border border-white/[0.07] bg-[#151517] p-5 sm:p-8">
        <header>
          <h1 className="text-xl font-semibold text-white sm:text-2xl">{doc.title}</h1>
          <p className="mt-2 max-w-xl text-[15px] leading-relaxed text-zinc-400">
            {doc.description}
          </p>
          <span className="mt-3 inline-flex items-center rounded-full border border-white/10 bg-white/[0.03] px-2.5 py-1 text-[11px] font-medium text-zinc-400">
            {doc.comingSoon ? "Em breve" : `Custo: ${doc.cost ?? "1 request"}`}
          </span>

          {baseDoc.variants && baseDoc.variants.length > 1 && (
            <div className="mt-5">
              <span className="mb-2 block text-xs font-medium text-zinc-500">
                {baseDoc.variantLabel ?? "Tipo"}
              </span>
              <div
                role="radiogroup"
                aria-label={baseDoc.variantLabel ?? "Tipo"}
                className="flex flex-wrap gap-1 rounded-xl border border-white/[0.07] bg-[#0c0c0e] p-1 sm:inline-flex"
              >
                {baseDoc.variants.map((variant) => {
                  const selected = doc.variantId === variant.id;
                  return (
                    <button
                      key={variant.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => changeVariant(variant.id)}
                      className={`h-10 flex-1 whitespace-nowrap rounded-lg px-4 text-sm font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-300/60 sm:flex-none ${
                        selected
                          ? "bg-violet-400/20 text-violet-100"
                          : "text-zinc-500 hover:text-violet-200"
                      }`}
                    >
                      {variant.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </header>

        {doc.comingSoon ? (
          <div className="mt-7 rounded-xl border border-dashed border-white/[0.12] bg-white/[0.02] px-6 py-10 text-center">
            <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-xl bg-white/5 text-zinc-300">
              <Icon name="sparkles" className="h-5 w-5" />
            </div>
            <p className="mt-4 text-sm font-medium text-zinc-200">
              Este recurso estará disponível em breve.
            </p>
            <p className="mt-1 text-sm text-zinc-500">
              Enquanto isso, explore as APIs disponíveis na barra lateral.
            </p>
          </div>
        ) : (
          <>
            <div className="mt-7">
              <h2 className="text-sm font-semibold text-zinc-200">Método</h2>
              <span
                className={`mt-2 inline-flex rounded-md border px-2 py-1 font-mono text-[11px] font-semibold ${methodClass(doc.method)}`}
              >
                {doc.method}
              </span>
            </div>

            <div className="mt-6">
              <h2 className="text-sm font-semibold text-zinc-200">URL</h2>
              <div className="mt-2 rounded-lg border border-white/[0.07] bg-[#0c0c0e] px-3 py-2.5">
                <code className="break-all font-mono text-[13px] text-zinc-300">
                  {fullPath}
                </code>
              </div>
            </div>

            <div className="mt-6">
              <h2 className="text-sm font-semibold text-zinc-200">Parâmetros</h2>
              <div className="mt-3 overflow-x-auto rounded-xl border border-white/[0.07]">
                <table className="w-full min-w-[560px] text-left text-[13px]">
                  <thead className="bg-white/[0.02] text-[11px] uppercase tracking-wide text-zinc-500">
                    <tr>
                      <th className="px-4 py-3 font-medium">Nome</th>
                      <th className="px-4 py-3 font-medium">Tipo</th>
                      <th className="px-4 py-3 font-medium">Obrigatório?</th>
                      <th className="px-4 py-3 font-medium">Descrição</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/[0.06]">
                    {doc.params.map((param) => (
                      <tr key={param.name}>
                        <td className="whitespace-nowrap px-4 py-3 font-mono text-zinc-200">
                          {param.name}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-zinc-400">
                          {param.type}
                        </td>
                        <td className="whitespace-nowrap px-4 py-3 text-zinc-400">
                          {param.required ? "Sim" : "Não"}
                        </td>
                        <td className="px-4 py-3 leading-relaxed text-zinc-400">
                          {param.description}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {doc.preview && (
              <ApiPreview
                key={doc.variantId ?? doc.slug.join("/")}
                doc={doc}
                preview={doc.preview}
                onValuesChange={setPreviewValues}
              />
            )}

            {doc.playground && (
              <div className="mt-7">
                <h2 className="text-sm font-semibold text-zinc-200">
                  Personalize e veja o resultado
                </h2>

                <form
                  noValidate
                  onSubmit={(event) => {
                    event.preventDefault();
                    generatePreview();
                  }}
                  className="mt-3"
                >
                  {isCanvasPlayground(doc.playground) ? (
                    <div className="grid gap-3 sm:grid-cols-2">
                      <Field
                        label="Nome de usuário"
                        value={values.username}
                        onChange={(event) => updateValue("username", event.target.value)}
                        placeholder="Fulano"
                        autoComplete="off"
                        maxLength={100}
                      />
                      <Field
                        label="Título"
                        value={values.title}
                        onChange={(event) => updateValue("title", event.target.value)}
                        placeholder="Bem-vindo!"
                        autoComplete="off"
                        maxLength={200}
                      />
                      <div className="sm:col-span-2">
                        <Field
                          label="Subtítulo"
                          value={values.subtitle}
                          onChange={(event) => updateValue("subtitle", event.target.value)}
                          placeholder="Seja bem-vindo ao nosso grupo"
                          autoComplete="off"
                          maxLength={200}
                        />
                      </div>
                      <Field
                        label="Link do avatar"
                        value={values.avatarUrl}
                        onChange={(event) => updateValue("avatarUrl", event.target.value)}
                        placeholder="https://..."
                        autoComplete="off"
                      />
                      <Field
                        label="Link do fundo"
                        value={values.bgUrl}
                        onChange={(event) => updateValue("bgUrl", event.target.value)}
                        placeholder="https://..."
                        autoComplete="off"
                      />
                    </div>
                  ) : (
                    <div className="space-y-4">
                      <Field
                        label="Texto"
                        value={values.text}
                        onChange={(event) => updateValue("text", event.target.value)}
                        placeholder="Nem judas mentiu tanto assim"
                        autoComplete="off"
                        maxLength={500}
                      />
                      <div className="grid gap-4 sm:grid-cols-2">
                        <ColorPicker
                          label="Cor do fundo"
                          value={values.backgroundColor}
                          onChange={(color) => updateValue("backgroundColor", color)}
                        />
                        <ColorPicker
                          label="Cor do texto"
                          value={values.textColor}
                          onChange={(color) => updateValue("textColor", color)}
                        />
                      </div>
                      <div>
                        <span className="mb-2 block text-xs font-medium text-zinc-500">
                          Alinhamento
                        </span>
                        <div className="inline-flex gap-1 rounded-lg border border-white/[0.07] bg-[#0c0c0e] p-1">
                          {ALIGNMENTS.map((alignment) => (
                            <button
                              key={alignment.value}
                              type="button"
                              onClick={() => updateValue("position", alignment.value)}
                              aria-label={alignment.label}
                              aria-pressed={values.position === alignment.value}
                              title={alignment.label}
                              className={`flex h-8 w-8 items-center justify-center rounded-md transition ${
                                values.position === alignment.value
                                  ? "bg-violet-400/20 text-violet-100"
                                  : "text-zinc-500 hover:text-violet-200"
                              }`}
                            >
                              <Icon name={alignment.icon} className="h-4 w-4" />
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="grid gap-3 sm:grid-cols-2">
                        <Field
                          label="Tamanho da fonte (16–110)"
                          type="number"
                          min={16}
                          max={110}
                          value={values.fontSize}
                          onChange={(event) => updateValue("fontSize", event.target.value)}
                          placeholder="72"
                          autoComplete="off"
                        />
                      </div>
                      {(doc.playground === "attp" || doc.playground === "abrat") && (
                      <div className="grid gap-3 sm:grid-cols-2">
                        <label className="block">
                          <span className="mb-1.5 block text-xs font-medium text-zinc-500">Efeito</span>
                          <select
                            value={values.effect}
                            onChange={(event) => updateValue("effect", event.target.value)}
                            className="h-11 w-full rounded-xl border border-white/[0.08] bg-[#0c0c0e] px-3 text-sm text-white outline-none transition focus:border-white/20"
                          >
                            {EFFECT_OPTIONS.map((effect) => (
                              <option key={effect} value={effect}>
                                {effect}
                              </option>
                            ))}
                          </select>
                        </label>

                        <Field
                          label="Duração em segundos (1–8)"
                          type="number"
                          min={1}
                          max={8}
                          value={values.duration}
                          onChange={(event) => updateValue("duration", event.target.value)}
                          placeholder="3"
                          autoComplete="off"
                        />
                        <Field
                          label="Quadros por segundo (5–20)"
                          type="number"
                          min={5}
                          max={20}
                          value={values.fps}
                          onChange={(event) => updateValue("fps", event.target.value)}
                          placeholder="12"
                          autoComplete="off"
                        />
                        </div>
                      )}
                    </div>
                  )}

                  {playgroundError && (
                    <div role="alert" className="mt-3 rounded-xl border border-red-400/20 bg-red-400/[0.06] px-4 py-3 text-xs leading-relaxed text-red-200">
                      {playgroundError}
                    </div>
                  )}

                  <div className="mt-4 overflow-hidden rounded-xl border border-white/[0.07] bg-[#0c0c0e]">
                    <div className={`relative ${previewAspect}`}>
                      {previewSrc && (
                        <Image
                          key={previewSrc}
                          src={previewSrc}
                          alt={`Pré-visualização de ${doc.title.toLowerCase()}`}
                          width={previewWidth}
                          height={previewHeight}
                          unoptimized
                          draggable={false}
                          onLoad={() => setPreviewLoading(false)}
                          onError={() => {
                            setPreviewLoading(false);
                            setPreviewError(true);
                          }}
                          className="h-full w-full object-cover"
                        />
                      )}

                      {previewLoading && (
                        <div role="status" className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-[#0c0c0e]/90 px-4 text-center">
                          <span aria-hidden="true" className="h-6 w-6 animate-spin rounded-full border-2 border-violet-400/25 border-t-violet-300 motion-reduce:animate-none" />
                          <span className="text-xs text-zinc-400">Carregando prévia...</span>
                        </div>
                      )}

                      {previewError && !previewLoading && (
                        <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 bg-[#0c0c0e] px-6 text-center">
                          <span className="text-sm text-zinc-300">
                            Não foi possível gerar a pré-visualização.
                          </span>
                          <span className="text-xs text-zinc-500">
                            Verifique os dados e tente novamente.
                          </span>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="mt-3 flex flex-wrap items-center gap-3">
                    <button
                      type="submit"
                      disabled={previewLoading || !canGenerate}
                      className="flex h-11 items-center justify-center rounded-xl border border-violet-400/20 bg-violet-400/[0.08] px-5 text-sm font-semibold text-violet-200 transition hover:border-violet-300/40 hover:bg-violet-400/15 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {previewLoading ? "Gerando..." : "Gerar pré-visualização"}
                    </button>
                    {previewSrc && !previewLoading && !previewError && (
                      <a
                        href={previewSrc}
                        download={`orbit-${doc.playground}.${doc.playground === "attp" || doc.playground === "abrat" ? "gif" : "png"}`}
                        className="flex h-11 items-center justify-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.04] px-5 text-sm font-semibold text-zinc-200 transition hover:bg-white/[0.08] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-300/60"
                      >
                        <Icon name="download" className="h-4 w-4" />
                        Baixar resultado
                      </a>
                    )}
                    <span className="text-xs text-zinc-500">
                      {doc.playground === "abrat" || doc.playground === "attp"
                        ? "GIF animado · "
                        : ""}
                      Prévia gratuita: não consome seus requests.
                    </span>
                  </div>
                </form>
              </div>
            )}

            <div className="mt-7">
              <div className="flex items-center justify-between gap-3">
                <h2 className="text-sm font-semibold text-zinc-200">
                  Exemplo em JavaScript
                </h2>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setRevealedToken((value) => !value)}
                    disabled={!apiKey}
                    aria-label={revealedToken ? "Ocultar API Key" : "Mostrar API Key"}
                    title={revealedToken ? "Ocultar API Key" : "Mostrar API Key"}
                    className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-violet-400/10 hover:text-violet-200 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Icon name={revealedToken ? "eyeOff" : "eye"} className="h-4 w-4" />
                  </button>
                  <button
                    type="button"
                    onClick={copyExample}
                    aria-label="Copiar exemplo"
                    title="Copiar exemplo"
                    className={`flex h-8 w-8 items-center justify-center rounded-lg transition hover:bg-violet-400/10 ${
                      copied ? "text-emerald-400" : "text-zinc-400 hover:text-violet-200"
                    }`}
                  >
                    <Icon name={copied ? "check" : "copy"} className="h-4 w-4" />
                  </button>
                </div>
              </div>

              <div className="mt-2 overflow-x-auto rounded-xl border border-white/[0.07] bg-[#0c0c0e]">
                <pre className="whitespace-pre-wrap break-words p-4 font-mono text-[12px] leading-relaxed text-zinc-300 sm:text-[13px]">
                  <code>{code}</code>
                </pre>
              </div>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
