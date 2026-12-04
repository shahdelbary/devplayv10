import { redirect } from "next/navigation";

// This used to send you into the Item4Gamer sync page. That supplier is
// retired, so it goes to the providers page, where FoxReload lives.
export default function LegacyApiCenterTemplate() {
  redirect("/admin/providers");
}
