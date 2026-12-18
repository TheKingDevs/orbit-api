import type { Metadata } from "next";
import { notFound } from "next/navigation";
import ApiDocView from "@components/docs/ApiDocView";
import FeedbackPage from "@components/feedback/FeedbackPage";
import SupportPage from "@components/support/SupportPage";
import { docVariant, resolveDoc } from "@lib/docs";
import { buildPageMetadata } from "@lib/seo";

export const instant = false;

interface DocPageProps {
  params: Promise<{ slug: string[] }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}

function requestedVariant(
  search: { [key: string]: string | string[] | undefined }
): string | undefined {
  const tipo = search.tipo;
  return typeof tipo === "string" ? tipo : undefined;
}

export async function generateMetadata({
  params,
  searchParams
}: DocPageProps): Promise<Metadata> {
  const { slug } = await params;
  const resolved = resolveDoc(slug);

  if (!resolved) {
    return {
      title: "Documentação",
      robots: { index: false, follow: false }
    };
  }

  const { doc } = resolved;
  const variant = docVariant(
    doc,
    requestedVariant(await searchParams) ?? resolved.variantId
  );

  return buildPageMetadata({
    title: doc.title,
    description: variant?.description ?? doc.description,
    path: `/app/doc/${doc.slug.join("/")}`,
    noIndex: true
  });
}

export default async function DocPage({ params, searchParams }: DocPageProps) {
  const { slug } = await params;
  const resolved = resolveDoc(slug);

  if (!resolved) notFound();

  if (slug.length === 1 && slug[0] === "sugestao") {
    return <FeedbackPage />;
  }

  if (slug.length === 1 && slug[0] === "suporte") {
    return <SupportPage />;
  }

  const { doc } = resolved;
  const initialVariantId =
    requestedVariant(await searchParams) ?? resolved.variantId;

  return (
    <ApiDocView
      key={`${doc.slug.join("/")}:${initialVariantId ?? ""}`}
      doc={doc}
      initialVariantId={initialVariantId}
    />
  );
}
