-- ADR-034 §3.2: the name that the client's e-mail and link page show. It is the one the agency chose for
-- this client's reports. Without one it was the account's name, which sign-up makes from the person's
-- address ("jane.doe's account") and nothing changes: a part of a person's address, told to a third party.
-- Now it is a phrase that is true of every agency, the one the e-mail prints when it withholds a name.
-- Still NULL for an org without an agency: its e-mail ends with `no_agency` (0172).
CREATE OR REPLACE FUNCTION confirmation_agency_name(p_org uuid) RETURNS text
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT coalesce((SELECT b.display_name FROM public.report_branding b WHERE b.org_id = p_org),
                  (SELECT 'An agency that uses Levyrail' FROM public.organizations c
                    WHERE c.id = p_org AND c.parent_org_id IS NOT NULL))
$$;
