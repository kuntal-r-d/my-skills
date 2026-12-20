/**
 * The two id forms connector-mcp uses for a Google Drive item.
 *
 * - `id`: account-qualified, `<accountId>:google:drive:<encodedNativeId>`, where
 *   the native id has `%` written as `%25` and `:` as `%3A`. Every
 *   create_folder, upload_file and list_files result carries it, and the write
 *   tools and fetch_file_text accept it.
 * - `nativeId`: Drive's own file id. create_folder and upload_file results carry
 *   it; list_files results do not. list_files' `folder` filter accepts only
 *   this form: given the qualified id it answers NOT_FOUND folder_not_found.
 *
 * So a folder is kept as both: the qualified id for the write tools and
 * fetch_file_text, the native id for list_files.
 */

export const DRIVE_ID_MARKER = ':google:drive:';

export interface DriveRef {
  /** The id to give the write tools and fetch_file_text (qualified when connector-mcp gave one). */
  id: string;
  /** Drive's own id, the only form list_files' `folder` filter accepts. */
  nativeId: string;
}

const ENCODED_NATIVE = /^(?:[^%:]|%25|%3A)+$/;

/** The account part of a qualified id, or null for a native id. */
export function driveIdAccount(id: string): string | null {
  const at = id.indexOf(DRIVE_ID_MARKER);
  return at > 0 ? id.slice(0, at) : null;
}

/** Drive's own id from either form. A native id comes back unchanged. */
export function nativeDriveId(id: string): string {
  if (typeof id !== 'string' || id.length === 0) throw new Error('a Drive id is empty');
  const at = id.indexOf(DRIVE_ID_MARKER);
  if (at < 0) {
    if (id.includes(':')) throw new Error('not a Drive id: it is neither a Drive file id nor a connector-mcp Google Drive id');
    return id;
  }
  const encoded = id.slice(at + DRIVE_ID_MARKER.length);
  if (at === 0 || !ENCODED_NATIVE.test(encoded)) throw new Error('not a well-formed connector-mcp Google Drive id');
  return encoded.replaceAll('%3A', ':').replaceAll('%25', '%');
}

/** Both forms of an item from a connector-mcp result: `nativeId` when the result has it, else derived from `id`. */
export function driveRef(item: { id: string; nativeId?: string | null }): DriveRef {
  const nativeId = typeof item.nativeId === 'string' && item.nativeId.length > 0 ? item.nativeId : nativeDriveId(item.id);
  return { id: item.id, nativeId };
}
