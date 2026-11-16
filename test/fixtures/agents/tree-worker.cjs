const {spawn}=require('node:child_process');
const {writeFileSync,existsSync,readFileSync}=require('node:fs');
const {join}=require('node:path');
const mode=process.argv[2],root=process.argv[3];
if(mode==='echo'){
 let text='';process.stdin.on('data',x=>text+=x);process.stdin.on('end',()=>process.stdout.write(JSON.stringify({args:process.argv.slice(3),text})));
}else if(mode==='child'){
 writeFileSync(join(root,'child.pid'),String(process.pid));setInterval(()=>{},1000);setTimeout(()=>process.exit(0),12000);
}else{
 const child=spawn(process.execPath,[__filename,'child',root],{detached:true,stdio:'ignore',windowsHide:true});child.unref();
 const ready=setInterval(()=>{if(existsSync(join(root,'child.pid'))&&Number(readFileSync(join(root,'child.pid'),'utf8'))===child.pid){clearInterval(ready);console.log('TREE_READY');if(mode==='finish')process.exit(0);}},10);
 setTimeout(()=>process.exit(0),15000);
}
