import fs from 'node:fs';
import path from 'node:path';
import type { BatchStore } from './batches.js';
import type { GitBlob } from './git-review.js';
import { gitReviewFingerprintSync, type GitInventory } from './review-evidence.js';
import type { CodeSource } from './types.js';
import { matchesBlob } from './workspace.js';

function scan(dir:string,deadline:number){
  const inventory:GitInventory={index:'',entries:new Map()};
  const version=gitReviewFingerprintSync(dir,deadline,inventory);
  return {...inventory,version};
}

function parents(files:Iterable<string>){
  const result=new Set<string>();
  for(const file of files){
    for(let i=file.indexOf('/');i>=0;i=file.indexOf('/',i+1))result.add(file.slice(0,i));
  }
  return result;
}

// Only manual merges from a common in-place producer may use this receipt.
// Never silently rebase a prompt or review on the combined directory.
export function parallelMerge(rows:BatchStore,dir:string,ref:CodeSource,deadline:number){
  const before=scan(dir,deadline);
  const prior=rows.siblingMerge(ref.dispatchId,ref.instanceId,ref.version);
  if(before.version!==(prior?.current ?? ref.version))throw new Error('原地上游版本已变化，请核对主目录。');
  const previous=new Set(prior?.paths);
  const previousDirs=parents(previous);
  const targets=new Map<string,GitBlob|undefined>();
  return {
    version:before.version,
    check(files:string[],prefix:string,blobs:Map<string,GitBlob>){
      for(const file of files){
        if(!file.startsWith(prefix))throw new Error('并行合回超出授权范围。');
        const name=file.slice(prefix.length);
        if(previous.has(name) || previousDirs.has(name))
          throw new Error('并行分支与已合回路径重叠，请保留工作树并人工整合。');
        targets.set(name,blobs.get(file));
      }
      for(const parent of parents(targets.keys()))if(previous.has(parent))
        throw new Error('并行分支存在文件和目录冲突，请人工整合。');
      return prior ? '主目录已合回同一上游的其他分支，本次路径互不重叠。请核对组合效果并重新测试。' : undefined;
    },
    record(){
      const after=scan(dir,Date.now()+8000);
      if(!targets.size || before.index!==after.index)throw new Error('主目录版本已变化。');
      for(const name of new Set([...before.entries.keys(),...after.entries.keys()])){
        if(!targets.has(name) && before.entries.get(name)!==after.entries.get(name))
          throw new Error('主目录有其他变更。');
      }
      // Do not certify concurrent edits, ignored outputs or transformed
      // bytes as a supervisor merge. Missing evidence keeps the old fence.
      let remaining=512*1024*1024;
      const chunk=Buffer.allocUnsafe(128*1024);
      for(const [name,blob] of targets){
        const file=path.join(dir,name);
        if(fs.realpathSync(path.dirname(file))!==path.dirname(file))throw new Error('路径已变化。');
        const stat=fs.lstatSync(file,{throwIfNoEntry:false});
        if(!blob && !stat)continue;
        if(!blob || !stat?.isFile() || !after.entries.has(name) ||
            (remaining-=stat.size)<0 || !matchesBlob(file,stat,blob,chunk))
          throw new Error('无法核实合回文件。');
      }
      rows.recordSiblingMerge(ref.dispatchId,ref.instanceId,ref.version,after.version,[...previous,...targets.keys()]);
    },
  };
}
