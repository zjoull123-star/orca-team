"""Check an operator's offline rollback source and bind evidence to a pending handoff."""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import tempfile

PACKAGE = Path(__file__).resolve().parent
sys.path.insert(0, str(PACKAGE/"candidate/program/bin"))

import pg_candidate as existing
from pg_offline import (
    FORMAT, PG_IMAGE, JSON_file, canonical, digest, directory, path, pin, require,
    select_program, valid_database,
)

EVIDENCE_FORMAT = "orca-team-release-evidence-v1"
A20_ENDPOINTS = {
    "a20-same-version": ("candidate", "candidate"),
    "a20-older-web": ("rollback", "candidate"),
    "a20-newer-web": ("candidate", "rollback"),
}
ENDPOINT_DIGESTS = {"web": ("bundleSha256", "webBundleSha256"),
                    "service": ("archiveSha256", "serverArchiveSha256")}
STABLE_VERSION = re.compile(r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)")

CHECK_LABELS = {
    "a20-same-version": "A20 同版 · 候选 Web 与候选服务",
    "a20-older-web": "A20 旧 Web → 候选服务",
    "a20-newer-web": "A20 候选 Web → 旧服务",
    "a21-paired-rollback": "A21 成套回退 · 旧程序与升级前完整卷",
}
REFERENCE_REASONS = {
    "no-recorded-combination": "报告欠缺实测组合指纹",
    "declared-historical-reference": "报告登记为历史参考",
    "different-combination": "报告的实测组合与本次选择不同",
    "no-observed-web-service": "报告未绑定实测 Web 和服务各自的版本与摘要",
    "different-web-service": "报告所记录的 Web 或服务版本／摘要与所选方向不一致",
    "selected-versions-not-directional": "所选 Web 和服务的实际版本不构成此跨版方向",
    "selected-endpoints-not-distinct": "所选两套物料共用 Web 资源或服务归档，无法证明此跨版方向",
    "actual-rollback-source-unverified": "现场旧版来源待核对",
    "rollback-upstream-lock-missing": "可信旧版锁待补",
    "selected-materials-incomplete": "所选物料尚不完整",
}
REVIEW_LABELS = {
    "evidence-applicability-to-the-selected-pair": "审阅随件报告及其对所选组合的适用性",
    "isolated-upgrade-and-official-compatibility-results": "核对隔离升级与兼容结果",
    "rollback-verify-and-reconcile-any-failed-writes": "核对回退与失败写入对账结果",
    "owner-approval-on-the-selected-pair-and-current-revocations": "向所有者提交所选组合及现行撤权核对结果",
    "two-internal-users-one-business-day-canary": "获准后按原流程安排两名内部用户、一个工作日的灰度",
}


def pinned_input(option, description):
    filename, expected = option
    source = path(filename)
    require(stat.S_ISREG(source.lstat().st_mode), f"{description} must be a regular file")
    contents = source.read_bytes()
    require(sha256(contents).hexdigest() == pin(expected), f"{description} digest differs")
    return contents, expected


def rollback_options(parser):
    parser.add_argument("--rollback-source", nargs=2, metavar=("RESTORE_JSON", "SHA256"),
                        help="offline copy of the actual prior installation's restore.json and its trusted digest")
    parser.add_argument("--rollback-lock", nargs=2, metavar=("UPSTREAM_LOCK", "SHA256"),
                        help="prior upstream release lock if it was delivered separately")


def packaged_reference(pair):
    reference = JSON_file(PACKAGE/"MATERIALS.json")["rollback-reference"]
    return all(pair[key] == reference[key] for key in ("releaseSha256", "teamImage"))


def rollback_review(args, pair, embedded_lock, database=None, organization=None):
    result = {"source": "missing", "matchesPackagedReference": packaged_reference(pair),
              "upstream": embedded_lock, "upstreamSource": "embedded" if embedded_lock else "missing"}
    if args.rollback_source:
        raw, source_pin = pinned_input(args.rollback_source, "old installation record")
        record = json.loads(raw)
        require(record["format"] == FORMAT and valid_database(record["database"], record["organization"]),
                "invalid old installation record")
        pin(record["backupSha256"])
        pin(record["authoritySha256"])
        require(all(record[key] == pair[key] for key in ("releaseSha256", "teamImage")),
                "old installation record does not match the selected rollback program and image")
        if database is not None:
            require((record["database"], record["organization"]) == (database, organization),
                    "old installation record differs from the selected database or organization")
        result.update(source="matches-operator-installation-record", sourceSha256=source_pin)

    if args.rollback_lock:
        raw, lock_pin = pinned_input(args.rollback_lock, "old upstream lock")
        # Use the existing component check without adding anything to the locked old payload.
        with tempfile.TemporaryDirectory(prefix="orca-release-lock.") as private:
            share = Path(private)/"share"
            share.mkdir()
            (share/"upstream-lock.json").write_bytes(raw)
            supplied_lock = existing.upstream_lock(Path(private), pair["components"]["native"])
        if embedded_lock:
            require(all(embedded_lock[key] == supplied_lock[key] for key in ("tag", "commit", "build", "agentCliVersions")),
                    "external old upstream lock differs from the embedded lock")
        result.update(upstream=supplied_lock, upstreamSource="operator-lock", upstreamSha256=lock_pin)
    return result


def inspect_pair(program, images, release_pin, descriptor_pin):
    manifest = JSON_file(existing.checked_file(program/"SHA256.json", release_pin, "old release manifest digest differs"))
    components = {"postgres": manifest["postgres"], "native": manifest.get("native"),
                  "nodeSha256": manifest["files"]["node/bin/node"][1]}
    require(components["native"] and components["postgres"]["reference"] == PG_IMAGE,
            "old program does not have the compatible PostgreSQL and workbench components")
    pair = {"releaseSha256": release_pin, "components": components}
    select_program(program, pair)
    description = existing.pinned_images(images, descriptor_pin, release_pin)
    pair["teamImage"] = description["teamImage"]
    return pair, description, existing.upstream_lock(program, components["native"])


def inspect_rollback(args):
    program, images = map(path, (args.program, args.images))
    pair, description, lock = inspect_pair(program, images, args.release_sha256, args.images_json_sha256)
    review = rollback_review(args, pair, lock)
    return {"status": "pending", "materialsVerified": True, "portalOpened": False, "productionApproved": False,
            "release": pair, "imageDescriptorSha256": args.images_json_sha256,
            "imageArchiveSha256": description["archiveSha256"], "rollbackReview": review}


def combination_fields(check):
    slots = ("candidate",) if check == "a20-same-version" else ("candidate", "rollback")
    keys = ("releaseSha256", "teamImage", "backupSha256") if check == "a21-paired-rollback" else ("releaseSha256", "teamImage")
    return slots, keys


def combination(plan, check):
    slots, keys = combination_fields(check)
    return {slot: {key: plan[slot].get(key) for key in keys} for slot in slots}


def web_service_selection(plan, check):
    native = {name: (plan[name].get("components") or {}).get("native") for name in ("candidate", "rollback")}
    web_slot, service_slot = A20_ENDPOINTS[check]
    if not (native.get(web_slot) and native.get(service_slot)):
        return None, "selected-materials-incomplete"
    selected = {}
    for role, slot in (("web", web_slot), ("service", service_slot)):
        declared, component = ENDPOINT_DIGESTS[role]
        version = native[slot]["orcaVersion"]
        if not STABLE_VERSION.fullmatch(version):
            return None, "selected-materials-incomplete"
        selected[role] = {"version": version, declared: native[slot][component]}
    if web_slot == service_slot:
        return selected, None
    web, service = (tuple(map(int, selected[role]["version"].split("."))) for role in ("web", "service"))
    in_order = web < service if check == "a20-older-web" else web > service
    if not in_order:
        return selected, "selected-versions-not-directional"
    if any(native[web_slot][field] == native[service_slot][field] for _, field in ENDPOINT_DIGESTS.values()):
        return selected, "selected-endpoints-not-distinct"
    return selected, None


def read_evidence_index(option, attached):
    if not option:
        return {"checks": {}}
    raw, expected = pinned_input(option, "evidence index")
    index = json.loads(raw)
    require(set(index) == {"format", "checks"} and index["format"] == EVIDENCE_FORMAT,
            "invalid evidence index format")
    require(isinstance(index["checks"], dict), "evidence checks must be keyed by check name")
    for check, record in index["checks"].items():
        require(check in existing.EVIDENCE_CHECKS and check in attached, "indexed evidence must be attached to the same check")
        fields = {"reportSha256", "kind", "combination"}
        require(isinstance(record, dict) and
                (set(record) == fields or (check in A20_ENDPOINTS and set(record) == fields | {"webService"}))
                and record["kind"] in {"observed-run", "reference"},
                "evidence entries require a report digest, kind and recorded combination")
        require(pin(record["reportSha256"]) == attached[check], "indexed report digest differs from the attached report")
        slots, keys = combination_fields(check)
        declared = record["combination"]
        require(set(declared) == set(slots), "evidence needs the recorded slots for this check")
        for values in declared.values():
            require(set(values) == set(keys), "evidence needs the recorded release, image and applicable backup digests")
            for key, value in values.items():
                pin(value.removeprefix("sha256:") if key == "teamImage" else value)
                if key == "teamImage":
                    require(value.startswith("sha256:"), "evidence team image needs the sha256: prefix")
        if "webService" in record:
            endpoints = record["webService"]
            require(isinstance(endpoints, dict) and set(endpoints) == set(ENDPOINT_DIGESTS),
                    "A20 evidence needs separate web and service observations")
            for role, (field, _) in ENDPOINT_DIGESTS.items():
                item = endpoints[role]
                require(isinstance(item, dict) and set(item) == {"version", field}
                        and isinstance(item["version"], str) and STABLE_VERSION.fullmatch(item["version"]),
                        "A20 observations require the actual stable version and artifact digest on both sides")
                pin(item[field])
    return {"sha256": expected, "checks": index["checks"]}


def applicability(status, review):
    attached = status["evidenceReferences"]
    claims = review["evidenceIndex"]["checks"]
    rollback = review["rollback"]
    result = {}
    for check in existing.EVIDENCE_CHECKS:
        entry = claims.get(check)
        selected, selection_issue = web_service_selection(status["plan"], check) if check in A20_ENDPOINTS else (None, None)
        outcome = {"status": "historical-reference"}
        if check not in attached:
            outcome = {"status": "missing", "reason": "no-report-attached"}
        elif not entry:
            outcome["reason"] = "no-recorded-combination"
        elif entry["kind"] == "reference":
            outcome["reason"] = "declared-historical-reference"
        else:
            expected = combination(status["plan"], check)
            different = [f"{slot}.{key}" for slot, fields in expected.items() for key, value in fields.items()
                         if value is not None and value != entry["combination"][slot][key]]
            if any(value is None for fields in expected.values() for value in fields.values()):
                outcome.update(reason="selected-materials-incomplete", differingFields=different)
            elif different:
                outcome.update(reason="different-combination", differingFields=different)
            elif selection_issue:
                outcome["reason"] = selection_issue
            elif selected and "webService" not in entry:
                outcome["reason"] = "no-observed-web-service"
            elif selected and selected != entry["webService"]:
                observed = entry["webService"]
                different = [f"webService.{role}.{key}" for role, fields in selected.items()
                             for key, value in fields.items() if value != observed[role][key]]
                outcome.update(reason="different-web-service", differingFields=different)
            elif check != "a20-same-version" and rollback["source"] == "missing":
                outcome["reason"] = "actual-rollback-source-unverified"
            elif check != "a20-same-version" and rollback["upstreamSource"] == "missing":
                outcome["reason"] = "rollback-upstream-lock-missing"
            else:
                outcome = {"status": "matches-combination", "reason": "recorded-combination-matches",
                           "reviewRequired": True}
        if check in attached:
            outcome["reportSha256"] = attached[check]
        if selected:
            outcome["selectedWebService"] = selected
            if selection_issue:
                outcome["selectionIssue"] = selection_issue
        result[check] = outcome
    return result


def show_review(handoff, expected):
    status = existing.candidate_status(handoff, expected)
    review = status.get("offlineReview")
    if review is None:
        lock = status["versions"]["rollback"]["upstream"]
        review = {"rollback": {"source": "missing", "matchesPackagedReference": packaged_reference(status["plan"]["rollback"]),
                               "upstream": lock, "upstreamSource": "embedded" if lock else "missing"},
                  "evidenceIndex": {"checks": {}}}
    status["offlineReview"] = review
    status["evidenceApplicability"] = applicability(status, review)
    status["evidenceStillNeeded"] = [check for check, item in status["evidenceApplicability"].items()
                                     if item["status"] != "matches-combination"]
    if review["rollback"]["upstreamSource"] != "missing" and "rollback-upstream-lock" in status["reviewRequired"]:
        status["reviewRequired"].remove("rollback-upstream-lock")
    if review["rollback"]["source"] == "missing":
        status["reviewRequired"].append("rollback-source-from-actual-installation")
    return status


def operator_checklist(status):
    rollback = status["offlineReview"]["rollback"]
    plan = status["plan"]
    approvals = {slot: plan[slot]["approval"]["status"] for slot in ("candidate", "rollback")}
    approval_label = {"pending": "待批"}
    candidate = approval_label.get(approvals["candidate"], approvals["candidate"])
    previous = approval_label.get(approvals["rollback"], approvals["rollback"])
    source_missing = rollback["source"] == "missing"
    lock = rollback["upstreamSource"]
    lines = [
        "离线交付检查清单",
        f"审批状态　候选{candidate}，回退{previous}。门户保持关闭。",
        "",
        "候选卷与回退卷的恢复范围",
        "- 分别核对各自卷摘要及完整项目清单，由所有者在同一审批计划内确认整套 PG 与工作台卷的读取范围。",
        "- 若备份包含排除项目或仅部分项目获准，请提供范围独立且获准的完整备份。物理 PG 卷按整卷读取。",
        "",
        "现场旧版及可信锁",
    ]
    for slot, label in (("candidate", "候选"), ("rollback", "回退")):
        count = status["versions"][slot].get("sourceProjectCount")
        detail = (f"封存清单记录 {count} 个项目。仍须独立核对来源及整卷审批。" if count is not None
                  else "封存清单未附源项目目录。向封存责任方取得对应记录后再审。")
        lines.insert(-2, f"- {label}卷　{detail}")
    source = ("待补上一安装的 restore.json 与可信 SHA-256，用于核对所选程序和镜像是否为现场旧版。"
              if source_missing else "上一安装记录已与所选旧程序及镜像吻合。")
    lines.append("- 旧版来源　" + source)
    if source_missing and rollback["matchesPackagedReference"]:
        lines.append("- 当前所选物料与随包参考旧版吻合，现场安装记录仍缺。")
    lock_status = {
        "embedded": "已核对旧程序内嵌锁。",
        "operator-lock": "已核对操作者提供的外置锁。",
        "missing": "待补：实际旧版的外置上游锁及可信 SHA-256。",
    }
    lines.append("- 可信旧版锁　" + lock_status[lock])
    lines.extend(["", "当前组合的兼容与回退证据"])
    for check, label in CHECK_LABELS.items():
        evidence = status["evidenceApplicability"][check]
        if evidence["status"] == "missing":
            detail = "待补报告"
        elif evidence["status"] == "matches-combination":
            detail = "实测组合匹配，报告内容和结果仍待人工复核"
        else:
            detail = "历史参考，" + REFERENCE_REASONS[evidence["reason"]]
            if evidence.get("differingFields"):
                detail += "（差异字段 " + "、".join(evidence["differingFields"]) + "）"
        selected = evidence.get("selectedWebService")
        versions = (f"（实际 Web {selected['web']['version']} ／服务 {selected['service']['version']}）"
                    if selected else "")
        lines.append(f"- {label}{versions}　{detail}。")
        issue = evidence.get("selectionIssue")
        if issue and issue != evidence["reason"]:
            lines.append("  " + REFERENCE_REASONS[issue] + "。")
    lines.extend(["", "下一步"])
    if source_missing or lock == "missing":
        lines.append("- 取回缺失的现场材料后运行 inspect-rollback，参数见包内 README.md。")
    needed = set(status["evidenceStillNeeded"])
    if needed.intersection(("a20-same-version", "a20-older-web", "a20-newer-web")):
        lines.append("- 为仍缺的 A20 分项补实测 Web 与服务指纹、连接、升级断线重连、数据和布局记录。")
    if "a21-paired-rollback" in needed:
        lines.append("- 为 A21 补实际成套回退报告，核对两份备份摘要、现行撤权、单写和失败增量。")
    if needed:
        lines.append("- 用适用于实际组合的报告及证据索引执行 prepare-candidate，写入新的待批目录。")
    for review, label in REVIEW_LABELS.items():
        if review in status["reviewRequired"]:
            lines.append("- " + label + "。")
    lines.extend(["", "可选合成验证",
                  "- 仅在使用离线 Pi 替身时准备固定 ARM64 本地执行镜像和固定摘要替身。",
                  "- 使用 inspect-public-mode --offline-public-pi PATH 核对依赖。公共新执行默认关闭。"])
    return "\n".join(lines)


def observed_file(filename):
    source = path(filename)
    require(stat.S_ISREG(source.lstat().st_mode), "expected a regular local input")
    return source, digest(source)


def inventory_pair(materials, backup_path):
    summary, pair, lock, arguments = {}, {}, None, []
    if materials:
        program, images = map(path, materials)
        _, release_pin = observed_file(program/"SHA256.json")
        _, descriptor_pin = observed_file(images/"images.json")
        pair, descriptor, lock = inspect_pair(program, images, release_pin, descriptor_pin)
        arguments = [str(program), release_pin, str(images), descriptor_pin]
        summary = {"program": str(program), "images": str(images), **pair,
                   "imageDescriptorSha256": descriptor_pin, "imageArchiveSha256": descriptor["archiveSha256"],
                   "embeddedUpstream": lock, "materialCheck": "local-program-and-archive-verified"}
    if backup_path:
        backup = path(backup_path)
        _, backup_pin = observed_file(backup/"manifest.json")
        pair["backupSha256"] = backup_pin
        summary.update(backup=str(backup), backupSha256=backup_pin, backupCheck="manifest-digest-only")
        if arguments:
            arguments.extend([str(backup), backup_pin])
    return summary, pair, lock, arguments if len(arguments) == 6 else []


def verify_candidate_lock(candidate, expected):
    """Join the trusted delivery lock to the locally verified program and OCI archive."""
    from pg_image_archive import archive_metadata, blob_name

    raw, lock_pin = pinned_input((PACKAGE/"upstream.lock.json", expected), "candidate upstream lock")
    lock = json.loads(raw)
    require(lock["format"] == "orca-team-upstream-lock-v1" and lock["productionApproved"] is False
            and lock["candidate"]["status"] == "pending", "candidate lock must describe a pending delivery")
    selected = lock["candidate"]
    materials = JSON_file(PACKAGE/"MATERIALS.json")["candidate"]
    values = {
        "releaseSha256": candidate["releaseSha256"],
        "imageArchiveSha256": candidate["imageArchiveSha256"],
        "imagesJsonSha256": candidate["imageDescriptorSha256"],
        "teamImage": candidate["teamImage"],
        **candidate["components"],
    }
    require(all(materials[key] == value for key, value in values.items())
            and selected["releaseSha256"] == values["releaseSha256"]
            and selected["archiveSha256"] == values["imageArchiveSha256"]
            and selected["descriptorSha256"] == values["imagesJsonSha256"]
            and selected["teamConfigDigest"] == values["teamImage"]
            and selected["postgresImage"] == materials["postgresImage"] == values["postgres"]["id"],
            "candidate program, image archive and material locks differ")

    program = Path(candidate["program"])
    embedded = JSON_file(program/"share/upstream-lock.json")
    manifest = JSON_file(program/"SHA256.json")
    upstream = lock["provenance"]["upstream"]
    provenance = lock["provenance"]
    native = values["native"]
    patched = provenance["artifacts"]
    storage = embedded["team_workbench_storage"]
    build = lock["teamStorageCandidate"]
    require(STABLE_VERSION.fullmatch(native["orcaVersion"])
            and upstream["tag"] == embedded["tag"] == "v" + native["orcaVersion"]
            and upstream["compatAppVersion"] == native["orcaVersion"]
            and upstream["commit"] == embedded["commit"]
            and upstream["tree"] == embedded["git_tree"] and re.fullmatch(r"[a-f0-9]{40}", upstream["tree"])
            and re.fullmatch(r"[a-f0-9]{40}", embedded["annotated_tag_object"])
            and provenance["toolchain"] == embedded["build"]
            and provenance["identity"] == embedded["team_optional_patch"]
            and provenance["inputs"] == embedded["team_build_inputs"]
            and patched == embedded["team_build_artifacts"]
            and patched["server"]["sha256"] == native["serverArchiveSha256"]
            and patched["web"]["sha256"] == native["webBundleSha256"]
            and storage["candidate"] == build["buildIdentity"] == materials["buildIdentity"]
            and storage["mode"] == build["mode"]
            and storage["parentReleaseSha256"] == build["parentReleaseSha256"]
            and embedded["production_approved"] is False,
            "candidate stable tag, source, toolchain or build provenance differs")
    for name, value in build.items():
        if name.endswith("Sha256"):
            pin(value)
    source_assets = {asset["name"]: asset for asset in embedded["assets"]}
    require(len(source_assets) == len(embedded["assets"])
            and {"orca-server-linux-arm64.tar.gz", "orca-server-sha256sums.txt"} <= source_assets.keys(),
            "frozen upstream release assets or checksum list missing")
    for asset in source_assets.values():
        require(re.fullmatch(r"sha256:[a-f0-9]{64}", asset["digest"])
                and type(asset.get("size")) is int and asset["size"] > 0,
                "invalid frozen upstream asset metadata")
    require(source_assets["orca-server-linux-arm64.tar.gz"]["digest"] ==
            "sha256:" + provenance["inputs"]["nativeSlot"]["officialServerArchiveSha256"],
            "official ARM64 source asset differs from the build inputs")

    # The existing image verification has already rooted every config and manifest.
    # Check the extra outer manifest ID against that verified OCI archive.
    _, documents = archive_metadata(Path(candidate["images"])/"images.tar.gz")
    identifier = selected["teamManifestDigest"]
    require(identifier in {entry["digest"] for entry in documents["index.json"]["manifests"]}
            and documents[blob_name(identifier)]["config"]["digest"] == values["teamImage"],
            "candidate OCI manifest does not match the locked Team configuration")
    adapter = {name: parts for name, parts in manifest["files"].items() if name.startswith("packages/orca-adapter/")}
    require(adapter, "candidate adapter payload missing")
    return {"sha256": lock_pin, "tag": upstream["tag"], "commit": upstream["commit"],
            "tagObject": embedded["annotated_tag_object"], "tree": upstream["tree"],
            "upstreamReleaseAssets": list(source_assets.values()), "candidateBuild": build,
            "teamPatch": provenance["identity"], "buildToolchain": provenance["toolchain"],
            "bundledNode": embedded["server"]["bundled_node"], "agentCliVersions": embedded["agent_cli_versions"],
            "adapterSha256": sha256(canonical(adapter)).hexdigest(), "native": native,
            "teamImage": values["teamImage"], "teamManifestDigest": identifier, "postgresImage": selected["postgresImage"]}


def select_inventory_mode(args):
    if args.mode is None:
        require(not args.candidate_lock_sha256 and not args.first_plan,
                "candidate lock and first plan options require an explicit inventory mode")
        return
    require(args.candidate_lock_sha256, "explicit inventory mode requires the trusted candidate lock SHA-256")
    existing.checked_file(PACKAGE/"upstream.lock.json", args.candidate_lock_sha256,
                          "candidate upstream lock digest differs")
    if args.mode == "first-install":
        require(not any((args.candidate_backup, args.rollback_materials, args.rollback_backup,
                         args.rollback_source_file, args.rollback_source_sha256,
                         args.rollback_lock_file, args.rollback_lock_sha256)),
                "first-install selects an empty target; omit upgrade and rollback inputs")
    else:
        require(not args.first_plan, "first plan requires first-install mode")
    if args.candidate_materials is None:
        args.candidate_materials = [PACKAGE/"candidate/program", PACKAGE/"candidate/images"]
    if args.first_plan:
        output = path(args.first_plan[-1])
        require(list(map(path, args.candidate_materials)) == [PACKAGE/"candidate/program", PACKAGE/"candidate/images"]
                and not output.is_relative_to(PACKAGE),
                "first plan must use packaged candidate materials and write outside the package")
        require(not os.path.lexists(output), "first plan output must be new")
        require(not args.evidence_index_output or output != path(args.evidence_index_output),
                "first plan and evidence index need distinct output files")


def delivery_review(args, locked, evidence):
    applicable = (("a20-same-version",) if args.mode == "first-install" else tuple(CHECK_LABELS))
    reference = JSON_file(PACKAGE/"references/d15-historical-evidence.json")
    review = {
        "mode": args.mode,
        "candidateLock": locked,
        "requiredEvidence": list(applicable),
        "notApplicable": [check for check in CHECK_LABELS if check not in applicable],
        "evidenceStillNeeded": [check for check in applicable if evidence[check]["status"] != "matches-combination"],
        "historicalEvidence": reference,
        "formalApproval": "pending",
        "canary": {"status": "not-run", "requiredInternalUsers": 2, "minimumBusinessDays": 1,
                   "prerequisites": ["review-applicable-compatibility-results", "obtain-owner-approval",
                                     "isolate-test-target", "pin-web-per-instance"]},
        "releaseStatus": "blocked",
        "manualReviewRequired": ["frozen-upstream-recheck-and-compatibility-sensitive-diff",
                                 "applicable-compatibility-evidence",
                                 "owner-approval", "two-internal-users-one-business-day-canary"],
    }
    if args.mode == "first-install":
        review["manualReviewRequired"].append("authorized-empty-isolated-target-and-tls")
        if args.first_plan:
            from pg_first_install import prepare
            database, organization, administrator, output = args.first_plan
            review["firstPlan"] = prepare(PACKAGE/"candidate/program", argparse.Namespace(
                database=database, organization=organization, administrator=administrator, output=output))
    else:
        review["canary"]["prerequisites"] += ["verify-actual-prior-installation", "isolated-upgrade-and-reset-pairing"]
        review["manualReviewRequired"] += ["actual-prior-installation-and-approved-whole-volumes",
                                          "reconcile-failed-writes-before-rollback", "drain-and-stop-writes-before-switch"]
    return review


def inventory_input(filename, trusted_pin):
    if not filename:
        require(trusted_pin is None, "a trusted digest needs its input file")
        return {"status": "not-supplied"}, None
    source, checksum = observed_file(filename)
    status = "observed-digest-only"
    if trusted_pin is not None:
        status = "trusted-digest-matches" if pin(trusted_pin) == checksum else "trusted-digest-differs"
    return {"path": str(source), "observedSha256": checksum, "status": status}, (
        [str(source), trusted_pin] if status == "trusted-digest-matches" else None)


def inventory_evidence(args):
    reports, recorded, imported_index = {}, {}, None
    if args.evidence_handoff:
        previous = path(args.evidence_handoff[0])
        prior = show_review(previous, args.evidence_handoff[1])
        reports = {check: (str(previous/"evidence"/(check + ".report")), checksum)
                   for check, checksum in prior["evidenceReferences"].items()}
        recorded = prior["offlineReview"]["evidenceIndex"]["checks"]
    added = set()
    for check, filename in args.evidence_report:
        require(check in existing.EVIDENCE_CHECKS and check not in added, "unknown or repeated evidence check")
        added.add(check)
        source, checksum = observed_file(filename)
        require(check not in reports or reports[check][1] == checksum,
                "select one report per check; the supplied file differs from its handoff attachment")
        reports[check] = (str(source), checksum)
    attached = {check: entry[1] for check, entry in reports.items()}
    if args.recorded_evidence_index:
        imported_index = [str(path(args.recorded_evidence_index[0])), args.recorded_evidence_index[1]]
        recorded = read_evidence_index(imported_index, attached)["checks"]
    return reports, attached, recorded, imported_index


def write_inventory_index(output, index, args):
    output = path(output)
    directory(output.parent)
    inputs = [*(args.candidate_materials or []), *(args.rollback_materials or []),
              args.candidate_backup, args.rollback_backup,
              args.evidence_handoff[0] if args.evidence_handoff else None]
    require(all(not output.is_relative_to(path(source)) for source in inputs if source),
            "evidence index output must be separate from the selected materials")
    with tempfile.TemporaryDirectory(prefix=".release-index.", dir=output.parent) as temporary:
        staged = Path(temporary)/"index.json"
        contents = canonical(index)
        staged.write_bytes(contents)
        os.link(staged, output)
    return [str(output), sha256(contents).hexdigest()]


def inventory_handoff(args):
    select_inventory_mode(args)
    if args.evidence_index_output:
        destination = path(args.evidence_index_output)
        directory(destination.parent)
        require(not destination.exists(), "evidence index output must be new")
    candidate, current_pair, _, candidate_args = inventory_pair(args.candidate_materials, args.candidate_backup)
    locked = verify_candidate_lock(candidate, args.candidate_lock_sha256) if args.mode else None
    rollback, old_pair, embedded_lock, rollback_args = inventory_pair(args.rollback_materials, args.rollback_backup)
    source, source_option = inventory_input(args.rollback_source_file, args.rollback_source_sha256)
    external_lock, lock_option = inventory_input(args.rollback_lock_file, args.rollback_lock_sha256)
    if args.rollback_source_file and args.rollback_materials:
        observed = JSON_file(path(args.rollback_source_file))
        source["differingFields"] = [key for key in ("releaseSha256", "teamImage") if observed.get(key) != old_pair[key]]
        if source["differingFields"]:
            source_option = None
    rollback_meta = {"source": "missing", "upstream": embedded_lock,
                     "upstreamSource": "embedded" if embedded_lock else "missing"}
    if args.rollback_materials:
        rollback_meta = rollback_review(argparse.Namespace(rollback_source=source_option, rollback_lock=lock_option),
                                        old_pair, embedded_lock)
    reports, attached, recorded, index_option = inventory_evidence(args)
    index = {"format": EVIDENCE_FORMAT, "checks": recorded}
    evidence = applicability({"plan": {"candidate": current_pair, "rollback": old_pair},
                              "evidenceReferences": attached},
                             {"rollback": rollback_meta, "evidenceIndex": {"checks": recorded}})
    if args.evidence_index_output:
        index_option = write_inventory_index(args.evidence_index_output, index, args)
    missing = []
    for name, materials, backup in (
        ("candidate", args.candidate_materials, args.candidate_backup),
        ("rollback", args.rollback_materials, args.rollback_backup),
    ):
        if not materials:
            missing.append(name + "-program-and-images")
        if not backup:
            missing.append(name + "-backup-manifest")
    if rollback_meta["source"] == "missing":
        missing.append("trusted-actual-rollback-source")
    if rollback_meta["upstreamSource"] == "missing":
        missing.append("trusted-rollback-upstream-lock")
    missing.extend(check for check, value in evidence.items() if value["status"] != "matches-combination")
    if args.mode == "first-install":
        missing = ["a20-same-version"] if evidence["a20-same-version"]["status"] != "matches-combination" else []
    if recorded and not index_option:
        missing.append("evidence-index-output")
    prepare = []
    if (candidate_args and rollback_args and (not recorded or index_option)
            and (args.mode != "upgrade" or not missing)):
        prepare = ["--candidate", *candidate_args, "--rollback", *rollback_args]
        for option, value in (("--rollback-source", source_option), ("--rollback-lock", lock_option),
                              ("--evidence-index", index_option)):
            if value:
                prepare.extend([option, *value])
        for check, report in reports.items():
            prepare.extend(["--evidence", check, *report])
    result = {"status": "inventory", "portalOpened": False, "productionApproved": False,
            "candidate": candidate, "rollback": rollback, "rollbackReview": rollback_meta,
            "oldInstallationRecord": source, "externalUpstreamLock": external_lock,
            "reports": {check: {"path": name, "observedSha256": checksum} for check, (name, checksum) in reports.items()},
            "evidenceIndex": index, "evidenceApplicability": evidence,
            "missingItems": missing, "prepareArguments": prepare,
            "operatorArgumentsRequired": ["--database", "--organization", "--output"]}
    if locked:
        result["deliveryReview"] = delivery_review(args, locked, evidence)
        if args.mode == "first-install":
            result["operatorArgumentsRequired"] = ([] if args.first_plan else
                ["prepare-first", "--database", "--organization", "--administrator", "--output"])
    return result


def stage_review(args):
    output = path(args.output)
    directory(output.parent)
    require(not output.exists(), "handoff output must be new")
    for side in (args.candidate, args.rollback):
        for index in (0, 2, 4):
            require(not output.is_relative_to(path(side[index])), "handoff output must be separate from its inputs")
    with tempfile.TemporaryDirectory(prefix=".release-review.", dir=output.parent) as temporary:
        stage = Path(temporary)/"pending"
        args.output = stage
        status = existing.prepare_candidate(args)
        plan = status["plan"]
        rollback = rollback_review(args, plan["rollback"], status["versions"]["rollback"]["upstream"],
                                   plan["database"], plan["organization"])
        index = read_evidence_index(args.evidence_index, status["evidenceReferences"])
        marker = stage/"handoff.json"
        record = JSON_file(marker)
        record["offlineReview"] = {"rollback": rollback, "evidenceIndex": index}
        marker.write_bytes(canonical(record))
        finalized = show_review(stage, digest(marker))
        output.mkdir(mode=0o700)
        try:
            for name in ("evidence", "plan.json", "handoff.json"):
                (stage/name).rename(output/name)
        except OSError:
            shutil.rmtree(output)
            raise
        return finalized


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(prog="team-release", description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    existing.candidate_commands(sub)
    prepare = sub.choices["prepare-candidate"]
    rollback_options(prepare)
    prepare.add_argument("--evidence-index", nargs=2, metavar=("INDEX_JSON", "SHA256"),
                         help="digest-pinned index of the actual combinations recorded by attached evidence")
    sub.choices["candidate-status"].add_argument("--operator", action="store_true",
                                                help="print a human-readable delivery checklist instead of JSON")
    inspect = sub.add_parser("inspect-rollback", help="check offline old program, images, lock and installation record")
    for field in ("program", "release-sha256", "images", "images-json-sha256"):
        inspect.add_argument("--" + field, required=True)
    rollback_options(inspect)
    inventory = sub.add_parser("inventory-handoff", help="read selected offline materials and list pending handoff inputs")
    inventory.add_argument("--mode", choices=("first-install", "upgrade"),
                           help="verify a pinned delivery and list lifecycle-specific blockers")
    inventory.add_argument("--candidate-lock-sha256", help="trusted SHA-256 of packaged upstream.lock.json")
    inventory.add_argument("--first-plan", nargs=4, metavar=("DB", "ORG", "ADMIN", "NEW_FILE"),
                           help="write a pending first-install plan through the existing preparer")
    for slot in ("candidate", "rollback"):
        inventory.add_argument("--" + slot + "-materials", nargs=2, metavar=("PROGRAM", "IMAGES"))
        inventory.add_argument("--" + slot + "-backup", metavar="BACKUP")
    inventory.add_argument("--rollback-source-file", metavar="RESTORE_JSON")
    inventory.add_argument("--rollback-source-sha256", metavar="TRUSTED_SHA256")
    inventory.add_argument("--rollback-lock-file", metavar="UPSTREAM_LOCK")
    inventory.add_argument("--rollback-lock-sha256", metavar="TRUSTED_SHA256")
    inventory.add_argument("--evidence-report", action="append", default=[], nargs=2, metavar=("CHECK", "REPORT"))
    evidence_source = inventory.add_mutually_exclusive_group()
    evidence_source.add_argument("--recorded-evidence-index", nargs=2, metavar=("INDEX_JSON", "TRUSTED_SHA256"))
    evidence_source.add_argument("--evidence-handoff", nargs=2, metavar=("HANDOFF", "TRUSTED_SHA256"))
    inventory.add_argument("--evidence-index-output", metavar="NEW_FILE")
    args = parser.parse_args()
    try:
        require(os.getuid() != 0, "run as the unprivileged owner")
        if args.command == "inspect-rollback":
            result = inspect_rollback(args)
        elif args.command == "inventory-handoff":
            result = inventory_handoff(args)
        elif args.command == "prepare-candidate":
            result = stage_review(args)
        else:
            result = show_review(path(args.handoff), args.handoff_sha256)
        if getattr(args, "operator", False):
            print(operator_checklist(result))
        else:
            print(json.dumps(result, sort_keys=True, indent=2 if args.command == "inventory-handoff" else None))
    except (ValueError, OSError, KeyError, TypeError, AttributeError) as error:
        parser.exit(1, f"Team release blocked: {error}\n")


if __name__ == "__main__":
    main()
