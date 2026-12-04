-- Admins could not see a deactivated provider.
--
-- providers_public_read (docs/multi_provider_foundation.sql) grants SELECT to
-- every authenticated user but only "using (active = true)". Policies are
-- OR'ed, and no other SELECT policy existed, so a provider with active = false
-- was invisible to everyone, admins included. /admin/providers therefore could
-- never list a paused provider, and once one was deactivated there was no way
-- to find it again in order to switch it back on.
--
-- This adds a second SELECT policy for admins only. It widens nothing for
-- ordinary customers: they still see active providers and nothing else.

drop policy if exists providers_admin_read on public.providers;
create policy providers_admin_read on public.providers for select to authenticated
using (
  exists (
    select 1 from public.profiles p
    where p.id = auth.uid()
      and p.status::text = 'active'
      and p.role::text in ('admin', 'super_admin', 'owner')
  )
);
