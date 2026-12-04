import { redirect } from "next/navigation";

/**
 * Item4Gamer is gone: the supplier shut down, its packages are switched off
 * and its sync pages talk to an API that no longer answers. The section is
 * kept in the tree so old orders can still be traced in the code, but it is
 * not reachable from the panel.
 */
export default function RetiredItem4GamerTemplate() {
  redirect("/admin/providers");
}
