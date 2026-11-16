const {readFileSync,writeFileSync}=require('node:fs');
const {join}=require('node:path');
const args=process.argv.slice(2);
const file=join(process.cwd(),'mcp.json');
if(args[0]==='mcp'&&args[1]==='list')process.stdout.write(readFileSync(file,'utf8'));
else if(args[0]==='mcp'&&args[1]==='add'){
 const servers=JSON.parse(readFileSync(file,'utf8'));const name=args[2];const boundary=args.indexOf('--');
 const updated={name,enabled:true,transport:{type:'stdio',command:args[boundary+1],args:args.slice(boundary+2)}};
 const index=servers.findIndex(x=>x.name===name);if(index<0)servers.push(updated);else servers[index]=updated;
 writeFileSync(file,JSON.stringify(servers));process.stdout.write('registered');
}else if(args[0]==='app-server')require('./approval-server.cjs');
else process.exitCode=1;
