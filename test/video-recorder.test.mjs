import test from 'node:test';
import assert from 'node:assert/strict';
import {videoBlurRegions,videoConcat,VideoRecorder} from '../src/video-recorder.ts';

test('video concat preserves irregular wall-clock intervals and the final still frame',()=>{
  const list=videoConcat([{name:'frame-0.jpg',at:20},{name:'frame-1.jpg',at:175},{name:'frame-2.jpg',at:950}],2000);
  assert.match(list,/duration 0.175000/);assert.match(list,/duration 0.775000/);assert.match(list,/duration 1.050000/);
  assert.equal(list.match(/file 'frame-2.jpg'/g).length,2);
  assert.throws(()=>videoConcat([],1000),/No video frames/);
});
test('video blur accepts only bounded integer pixel rectangles',()=>{
  assert.deepEqual(videoBlurRegions([{x:0,y:5,width:200,height:80}]),[{x:0,y:5,width:200,height:80}]);
  for(const value of ['1:2:3:4',[{x:-1,y:0,width:100,height:20}],[{x:0,y:0,width:Infinity,height:20}],Array(9).fill({x:0,y:0,width:10,height:10})])assert.throws(()=>videoBlurRegions(value));
});
test('missing encoder refuses before opening a capture source',async()=>{
  const recorder=new VideoRecorder('/unused-test-video-root','nonexistent-empir3-ffmpeg');let attached=false;
  await assert.rejects(recorder.start({surface:'browser'},async()=>{attached=true;return async()=>{};}),/needs ffmpeg/);
  assert.equal(attached,false);assert.equal(recorder.status().state,'failed');
});

// Security audit 2026-12-08 — bridge-cdp-8: saved recordings were written
// with default modes (0755 dirs, 0644 video.mp4 / recording.json).
test('saved recordings are private to the OS user',{skip:process.platform==='win32'&&'POSIX modes only'},async()=>{
  const {mkdtempSync,writeFileSync,chmodSync,statSync,readdirSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const oldUmask=process.umask(0o022);
  const tmp=mkdtempSync(join(tmpdir(),'empir3-video-'));
  try {
    // Stub encoder: answers -version, otherwise writes a non-empty file to its last argument.
    const stub=join(tmp,'ffmpeg-stub.sh');
    writeFileSync(stub,'#!/bin/sh\nif [ "$1" = "-version" ]; then echo stub; exit 0; fi\nfor last; do :; done\nprintf "video" > "$last"\n');
    chmodSync(stub,0o755);
    const root=join(tmp,'videos');
    const recorder=new VideoRecorder(root,stub);
    const png=Buffer.alloc(33);
    Buffer.from([137,80,78,71,13,10,26,10]).copy(png,0);
    png.writeUInt32BE(13,8);png.write('IHDR',12,'ascii');png.writeUInt32BE(2,16);png.writeUInt32BE(2,20);
    await recorder.start({surface:'browser'},async(frame)=>{await frame(png);return async()=>{};});
    const result=await recorder.stop();
    const dir=join(root,result.id);
    const mode=(p)=>statSync(p).mode&0o777;
    assert.equal(mode(root),0o700,`${root} must be 0700`);
    assert.equal(mode(dir),0o700,`${dir} must be 0700`);
    assert.equal(mode(join(dir,'video.mp4')),0o600,`${join(dir,'video.mp4')} must be 0600`);
    assert.equal(mode(join(dir,'recording.json')),0o600,`${join(dir,'recording.json')} must be 0600`);
    assert.deepEqual(readdirSync(dir).sort(),['recording.json','video.mp4']);
  } finally {
    process.umask(oldUmask);
    rmSync(tmp,{recursive:true,force:true});
  }
});
