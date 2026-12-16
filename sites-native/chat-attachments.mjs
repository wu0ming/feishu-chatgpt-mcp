const keyFormat = /^[A-Za-z0-9_-]{1,256}$/;

export function chatAttachments(messages) {
  const attachments = new Map();
  for (const message of messages) {
    const { message_id, msg_type, body, deleted } = message ?? {};
    if (typeof message_id !== 'string' || !message_id.startsWith('om_') || deleted || msg_type === 'sticker') continue;

    const add = (key, type, name) => {
      if (typeof key !== 'string' || !keyFormat.test(key)) return;
      const id = `${message_id}/${type}/${key}`;
      const attachment = { message_id, file_key: key, type, msg_type };
      if (typeof name === 'string' && name && name.length <= 180) attachment.file_name = name;
      if (!attachments.has(id) || attachment.file_name) attachments.set(id, attachment);
    };

    for (let content of [body?.content, body?.content_v2]) {
      if (typeof content === 'string') {
        try { content = JSON.parse(content); } catch { continue; }
      }
      const pending = [content];
      while (pending.length) {
        const node = pending.pop();
        if (!node || typeof node !== 'object' || (node.message_id && node.message_id !== message_id)) continue;
        add(node.image_key ?? node.img_key, 'image', node.file_name);
        const folder = node.is_folder === true || node.tag === 'folder' || node.file_type === 'folder' || msg_type === 'folder';
        add(node.folder_key ?? node.file_key, folder || node.folder_key ? 'folder' : 'file', node.file_name ?? node.name);
        if (node.tag === 'md' && typeof node.text === 'string') {
          for (const image of node.text.matchAll(/!\[[^\]\n]*\]\((img_[A-Za-z0-9_-]+)\)/g)) add(image[1], 'image');
        }
        for (const child of Object.values(node).reverse()) {
          if (child && typeof child === 'object') pending.push(child);
        }
      }
    }
  }
  return [...attachments.values()];
}
