import { createHash } from "node:crypto";

import { documentTypeId } from "@jointarp/module/document-path";
import { isHostOnlyDocumentType, type DocumentType } from "@jointarp/module/document-type";

import type {
  RoomBaseline,
  RoomEntity,
  RoomEntityOverlay,
  SessionModuleResources,
} from "../../shared/room-state";
import { stableJson } from "../../shared/room-state-schema";

/** 显示条件恒为 `false` 的主持资料类型；访客资源与房间同步都不携带这些类型的文档。 */
export function hostOnlyTypeIds(types: readonly DocumentType[]): ReadonlySet<string> {
  return new Set(types.filter(isHostOnlyDocumentType).map((type) => type.id));
}

function hostOnlyDocument(
  document: Pick<RoomEntity["document"], "path" | "docType">,
  hostTypes: ReadonlySet<string>,
) {
  const typeId = document.docType ?? documentTypeId(document.path);
  return typeId !== undefined && hostTypes.has(typeId);
}

/** 只保留类型身份，使引用和类型目录仍能识别主持资料；字段、公式与说明不下发。 */
function hostOnlyTypeShell(type: DocumentType): DocumentType {
  return {
    id: type.id,
    name: type.name,
    ...(type.designation ? { designation: type.designation } : {}),
    displayWhen: "false",
    fields: [],
  };
}

/**
 * 访客资源：剔除主持资料类型的全部文档并清空其类型定义，其余资料保持房主资源原样。
 * 版本对裁剪后的内容（不含房间信息）哈希，独立于房主的完整模组基线。
 */
export function guestModuleResources(resources: SessionModuleResources): SessionModuleResources {
  const hostTypes = hostOnlyTypeIds(resources.documentTypes);
  const { room, baseline, ...rest } = resources;
  const content = {
    ...rest,
    documentTypes: rest.documentTypes.map((type) =>
      hostTypes.has(type.id) ? hostOnlyTypeShell(type) : type,
    ),
    entities: Object.fromEntries(
      Object.entries(baseline.entities).filter(
        ([, entity]) => !hostOnlyDocument(entity.document, hostTypes),
      ),
    ),
  };
  const version = createHash("sha256").update(stableJson(content)).digest("hex");
  const { entities, ...guest } = content;
  return { ...guest, room, baseline: { version, entities } };
}

/**
 * 按访客基线裁剪累计覆盖：基线中不存在的实体只保留非主持类型的新建文档，
 * 主持资料（包括本局新建的）及其删除记录都不进入访客同步。
 */
export function guestRoomOverlays(
  overlays: Readonly<Record<string, RoomEntityOverlay>>,
  baseline: RoomBaseline,
  hostTypes: ReadonlySet<string>,
): Record<string, RoomEntityOverlay> {
  const result: Record<string, RoomEntityOverlay> = Object.create(null);
  for (const [id, overlay] of Object.entries(overlays)) {
    if (Object.hasOwn(baseline.entities, id)) result[id] = overlay;
    else if (
      overlay.created &&
      typeof overlay.document.path === "string" &&
      !hostOnlyDocument(
        { path: overlay.document.path, docType: overlay.document.docType },
        hostTypes,
      )
    )
      result[id] = overlay;
  }
  return result;
}

/** 房主侧完整实体中去掉主持资料，与访客覆盖使用同一判定。 */
export function guestRoomEntities(
  entities: Readonly<Record<string, RoomEntity>>,
  hostTypes: ReadonlySet<string>,
): Record<string, RoomEntity> {
  return Object.fromEntries(
    Object.entries(entities).filter(([, entity]) => !hostOnlyDocument(entity.document, hostTypes)),
  );
}
