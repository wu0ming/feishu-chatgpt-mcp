import { test } from 'node:test';
import assert from 'node:assert/strict';
import { insertDocImage } from './doc-image.mjs';
const bytes = Uint8Array.from([137,80,78,71,13,10,26,10,1,2,3]);
const args = { identity:'user', path:{document_id:'doc_test'}, body:{message_id:'om_test',image_key:'img_test',
  index:15, revision:28, client_token:'d45365cd-de01-4713-a45e-8a92114cfb36', file_name:'矩阵.png'} };
function harness({ oldToken='', broken=false, badMedia=false }={}) {
  let current=oldToken; const log=[];
  return { log, handlers:{
    async mediaGrant(){ log.push('grant'); return 'test-grant'; },
    async download(id,key){ assert.equal(id,'om_test');assert.equal(key,'img_test');log.push('download');
      return new Response(badMedia ? 'not an image' : bytes); },
    async request(url,options){
      log.push('upload');assert.equal(url,'https://open.feishu.cn/open-apis/drive/v1/medias/upload_all');
      assert.equal(options.headers.Authorization,'Bearer test-grant');assert.equal(options.redirect,'manual');
      assert.equal(options.body.get('parent_type'),'docx_image');assert.equal(options.body.get('parent_node'),'blk_test');
      assert.deepEqual(JSON.parse(options.body.get('extra')),{drive_route_token:'doc_test'});
      assert.equal(options.body.get('file_name'),'矩阵.png');assert.equal(options.body.get('size'),String(bytes.length));
      assert.deepEqual(new Uint8Array(await options.body.get('file').arrayBuffer()),bytes);
      return Response.json(broken ? {code:1061004} : {code:0,data:{file_token:'box_success'}});
    },
    async call(op,params,writes){
      log.push(op);assert.equal(params.path.document_id,'doc_test');
      if(op.endsWith('create')){
        assert.equal(writes,true);assert.equal(params.path.block_id,'doc_test');assert.equal(params.body.index,15);
        assert.equal(params.query.document_revision_id,28);assert.equal(params.query.client_token,args.body.client_token);
        assert.deepEqual(params.body.children,[{block_type:27,image:{}}]);
        return {data:{children:[{block_id:'blk_test',block_type:27}], document_revision_id:29}};
      }
      if(op.endsWith('get')) { assert.equal(writes,false);assert.equal(params.path.block_id,'blk_test');
        return {data:{block:{block_type:27,image:{token:current}}}}; }
      assert.equal(op,'docx.blocks.batch_update');assert.equal(writes,true);assert.equal(params.query.document_revision_id,29);
      assert.deepEqual(params.body.requests,[{block_id:'blk_test',replace_image:{token:'box_success'}}]);current='box_success';
      return {data:{document_revision_id:30}};
    },
  }};
}
test('document image uses exact user target and verifies inserted token by re-reading',async()=>{
  const f=harness();const r=await insertDocImage(args,f.handlers);
  assert.deepEqual(r,{ok:true,identity:'user',data:{document_id:'doc_test',block_id:'blk_test'}});
  assert.deepEqual(f.log,['grant','download','docx.blocks.children.create','docx.blocks.get','upload','docx.blocks.batch_update','docx.blocks.get']);
});
test('rejects invalid identities and non-images without document writes',async()=>{
  const f=harness({badMedia:true});
  await assert.rejects(insertDocImage({...args,identity:'tenant'},f.handlers),/Invalid/);
  await assert.rejects(insertDocImage(args,f.handlers),/Invalid image/);
  assert.deepEqual(f.log,['grant','download']);
});
test('does not replace a previously completed block on same-token retry',async()=>{
  const f=harness({oldToken:'box_prior'});assert.equal((await insertDocImage(args,f.handlers)).data.reused,true);
  assert.equal(f.log.includes('upload'),false);
});
test('upload provider error does not claim completion and returns precise placeholder',async()=>{
  const f=harness({broken:true});const r=await insertDocImage(args,f.handlers);
  assert.equal(r.ok,false);assert.equal(r.stage,'upload_document_media');assert.equal(r.block_id,'blk_test');
  assert.equal(r.provider_code,1061004);assert.equal(f.log.includes('docx.blocks.batch_update'),false);
});
