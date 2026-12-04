import { redirect } from "next/navigation";

// This used to send you into the Item4Gamer catalogue. That supplier is
// retired, so it goes to the provider-agnostic mapping tool instead.
export default function LegacyProviderOffersTemplate() {
  redirect("/admin/product-mapping");
}
