/**
 * 子课题独立空白的缓存判定（纯函数，便于单测）。
 *
 * 空白允许合法返回空数组，因此不能再用「是否存在 active 空白行」判断缓存命中；
 * 综述行上的 gaps_input_hash 记录了最近一次成功生成（含空结果）的输入指纹。
 */

export interface SubtopicGapsCacheInput {
  force: boolean;
  /** 综述行记录的上次成功空白生成指纹（旧数据可能为 null） */
  cachedHash: string | null | undefined;
  /** 本轮空白输入指纹 */
  inputHash: string;
  /** 当前 active 子课题空白行各自的 source_analysis_hash */
  existingHashes: readonly string[];
}

export function shouldReuseSubtopicGaps(input: SubtopicGapsCacheInput): boolean {
  if (input.force) return false;
  if (input.existingHashes.length > 0) {
    return input.existingHashes.every((hash) => hash === input.inputHash);
  }
  // 空结果：只有明确记录过同一指纹才算命中；旧数据没有记录时重新生成一次。
  return Boolean(input.cachedHash) && input.cachedHash === input.inputHash;
}
