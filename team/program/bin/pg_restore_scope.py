"""Validate owner-approved coverage of a sealed physical Team volume."""
import json
import re


MODE = "whole-pg-workspace"
SOURCE_FORMAT = "orca-team-source-project-inventory-v1"
PROJECT_ID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
ORG_SLUG = re.compile(r"[a-z0-9_-]{1,64}")
NEXT_STEP = (
    "Keep recovery closed. Supply a separate, complete backup that contains only the authorized "
    "scope, and have its exact digest and full volume scope approved. A physical PG volume cannot be cut by project."
)


def check(condition, reason):
    if not condition:
        raise ValueError(f"{reason}. {NEXT_STEP}")


def project_set(value):
    check(isinstance(value, list) and all(isinstance(project, str) and PROJECT_ID.fullmatch(project)
                                         for project in value), "Invalid project inventory or approval list")
    projects = set(value)
    check(len(projects) == len(value), "A volume scope list contains duplicate projects")
    return projects


def approved_scope(plan, pair):
    scope = pair.get("volumeScope")
    check(isinstance(scope, dict) and set(scope) == {"mode", "inventoryProjects", "approvedProjects", "excludedProjects"}
          and scope["mode"] == MODE, "Owner approval must cover the whole sealed PG and workspace volume")
    check(ORG_SLUG.fullmatch(plan["organization"]), "Invalid Team organization slug in the approved plan")
    inventory = project_set(scope["inventoryProjects"])
    approved = project_set(scope["approvedProjects"])
    excluded = project_set(scope["excludedProjects"])
    check(not (inventory & excluded), "The sealed volume contains an explicitly excluded project")
    check(approved == inventory, "The approved project scope differs from the sealed volume inventory")
    return {"mode": MODE, "inventoryProjects": sorted(inventory), "approvedProjects": sorted(approved),
            "excludedProjects": sorted(excluded)}


def catalog_projection(organization):
    check(ORG_SLUG.fullmatch(organization), "Invalid Team organization slug")
    return f"""
WITH selected AS (SELECT org FROM team.portal_orgs WHERE slug='{organization}'),
spaces AS (SELECT id FROM team.spaces JOIN selected USING(org) WHERE kind='project'),
projects AS (SELECT id FROM team.portal_projects JOIN selected USING(org))
SELECT jsonb_build_object(
    'organizationId', (SELECT org FROM selected),
    'projects', COALESCE((SELECT jsonb_agg(id ORDER BY id) FROM projects), '[]'::jsonb),
    'directoryMismatch', EXISTS (SELECT id FROM spaces EXCEPT SELECT id FROM projects)
                         OR EXISTS (SELECT id FROM projects EXCEPT SELECT id FROM spaces),
    'foreignOrganization', EXISTS (SELECT FROM team.portal_orgs WHERE slug<>'{organization}')
                          OR EXISTS (SELECT FROM team.spaces WHERE org NOT IN (SELECT org FROM selected))
                          OR EXISTS (SELECT FROM team.org_users WHERE org NOT IN (SELECT org FROM selected)),
    'otherDatabase', EXISTS (SELECT FROM pg_database WHERE NOT datistemplate
                             AND datname NOT IN (current_database(), 'postgres'))
);
"""


def catalog_inventory(database, organization, observed):
    identity = observed["organizationId"]
    check(isinstance(identity, str) and PROJECT_ID.fullmatch(identity), "The source organization is missing from the portal directory")
    check(observed["directoryMismatch"] is False, "The portal project directory and Team project catalog differ")
    check(observed["foreignOrganization"] is False and observed["otherDatabase"] is False,
          "The volume catalog contains another Team organization or application database")
    return {"format": SOURCE_FORMAT, "database": database, "organization": organization,
            "organizationId": identity, "projects": sorted(project_set(observed["projects"]))}


def sealed_inventory(manifest, *, database=None, organization=None, scope=None, required=False):
    inventory = manifest.get("sourceProjectInventory")
    if inventory is None and "sourceProjectInventory" not in manifest:
        check(not required, "The sealed manifest has no source project inventory; obtain the source sealing record")
        return None
    check(isinstance(inventory, dict) and set(inventory) == {"format", "database", "organization", "organizationId", "projects"}
          and inventory["format"] == SOURCE_FORMAT, "Invalid source project inventory in the sealed manifest")
    check(isinstance(inventory["database"], str) and re.fullmatch(r"[a-z][a-z0-9_]{0,62}", inventory["database"])
          and isinstance(inventory["organization"], str) and ORG_SLUG.fullmatch(inventory["organization"])
          and isinstance(inventory["organizationId"], str) and PROJECT_ID.fullmatch(inventory["organizationId"]),
          "Invalid source database or organization identity in the sealed manifest")
    projects = project_set(inventory["projects"])
    if database is not None:
        check((inventory["database"], inventory["organization"]) == (database, organization),
              "The approved database or organization differs from the sealed source inventory")
    if scope is not None:
        check(projects == set(scope["inventoryProjects"]), "The approved project inventory differs from the sealed source inventory")
    return inventory


def verify_catalog(docker, cid, database, organization, scope, source=None):
    inventory = catalog_inventory(database, organization, json.loads(docker.sql(cid, database, catalog_projection(organization))))
    check(inventory["projects"] == scope["inventoryProjects"] and
          (source is None or inventory == source),
          "The staged catalog differs from the approved whole-volume inventory")
    return inventory
