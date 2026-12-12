export function createPostgresStore(client) {
  async function rpc(op, k, args = {}) {
    const {data, error} = await client.rpc('tianyan_relay_record', {op, k, ...args});
    if (error) throw Object.assign(new Error('问答中转数据库操作失败'), {code:error.code});
    // Makers' SDK wraps scalar and null RPC results in rows. Lists are
    // already returned as the array of keys and must retain their shape.
    if (op !== 'list' && Array.isArray(data)) {
      if (data.length>1) throw Object.assign(new Error('数据库结果格式无效'),{code:'RECORD_FORMAT'});
      return data.length ? data[0] : null;
    }
    return data;
  }
  // Keep each Data API message small, including its base64 and JSON envelope.
  const partSize = 256 * 1024;
  const perPage = 3;
  async function inBatches(count, action) {
    const result = [];
    for (let start=0; start<count; start+=4) {
      const n = Math.min(4, count-start);
      result.push(...await Promise.all(Array.from({length:n}, (_,i)=>action(start+i))));
    }
    return result;
  }
  return {
    downloadPageCount(size) { return Math.ceil(size/(partSize*perPage)); },
    async get(key, {type} = {}) {
      const record = await rpc('get', key);
      if (record === null) return null;
      if (type === 'arrayBuffer') {
        if (record.format === 'base64') return Uint8Array.from(Buffer.from(record.data,'base64')).buffer;
        if (record.format !== 'parts' || !Number.isInteger(record.size) || record.size<=0 ||
            record.size>50*1024*1024 || record.count !== Math.ceil(record.size/partSize)) throw new Error('附件格式错误');
        const parts = await inBatches(record.count, async i=>{
          const part = await rpc('get',key+'/part/'+i);
          if (part?.format!=='base64') throw new Error('附件分片缺失');
          const bytes=Buffer.from(part.data,'base64');
          if (bytes.length!==Math.min(partSize, record.size-i*partSize)) throw new Error('附件分片不完整');
          return bytes;
        });
        return Uint8Array.from(Buffer.concat(parts,record.size)).buffer;
      }
      if (record.format !== 'json') throw new Error('记录格式错误');
      return record.data;
    },
    async downloadPart(key,page,wireSize) {
      // The committed per-task receipt already contains the verified wire length.
      // Older uploads still read their original manifest.
      const record=Number.isSafeInteger(wireSize) && wireSize>partSize && wireSize<=50*1024*1024
        ? {format:'parts',size:wireSize,count:Math.ceil(wireSize/partSize)} : await rpc('get',key);
      if (!record) return null;
      if (record.format==='base64') {
        if (page!==0) return null;
        return {page,pages:1,data:record.data};
      }
      if (record.format!=='parts' || record.size>50*1024*1024 ||
          record.count!==Math.ceil(record.size/partSize)) throw new Error('附件格式错误');
      const pages=Math.ceil(record.count/perPage);
      if (page>=pages) return null;
      const parts=await inBatches(Math.min(perPage,record.count-page*perPage),async j=>{
        const index=page*perPage+j;
        const value=await rpc('get',key+'/part/'+index);
        if(value?.format!=='base64') throw new Error('缺少附件分片');
        const bytes=Buffer.from(value.data,'base64');
        if(bytes.length!==Math.min(partSize,record.size-index*partSize)) throw new Error('附件分片不完整');
        return bytes;
      });
      return {page,pages,data:Buffer.concat(parts).toString('base64')};
    },
    async setJSON(key, value, options = {}) {
      const inserted = await rpc(options.onlyIfNew ? 'insert' : 'set', key, {val:{format:'json',data:value}});
      if (options.onlyIfNew && inserted !== true) {
        throw Object.assign(new Error('记录已存在'), {code:'PRECONDITION_FAILED'});
      }
    },
    async set(key, buffer) {
      const bytes = Buffer.from(buffer);
      if (bytes.length<=partSize) {
        await rpc('set',key,{val:{format:'base64',data:bytes.toString('base64')}});
        return;
      }
      const count=Math.ceil(bytes.length/partSize);
      await inBatches(count, i=>rpc('set',key+'/part/'+i,{val:{format:'base64',
        data:bytes.subarray(i*partSize,(i+1)*partSize).toString('base64')}}));
      await rpc('set',key,{val:{format:'parts',count,size:bytes.length}});
    },
    delete(key) { return rpc('delete', key); },
    async list({prefix='',limit=Infinity,cursor='',paginate=true} = {}) {
      const blobs = [];
      let after = cursor;
      while (blobs.length < limit) {
        const size = Math.min(500, limit-blobs.length);
        const keys = await rpc('list',prefix,{after_key:after,page_size:size+1});
        for (const key of keys.slice(0,size)) blobs.push({key});
        if (keys.length <= size) break;
        after = blobs[blobs.length-1].key;
        if (!paginate || blobs.length >= limit) return {blobs,cursor:after};
      }
      return {blobs};
    }
  };
}
