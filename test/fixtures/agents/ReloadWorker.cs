using System;using System.IO;using System.Threading;
class ReloadWorker {
 static int Main(){Console.InputEncoding=System.Text.Encoding.UTF8;Console.OutputEncoding=new System.Text.UTF8Encoding(false);string prompt=Console.In.ReadToEnd();Console.WriteLine("{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"fixture-reload-session\",\"model\":\"fixture-no-network\"}");while(!File.Exists("fixture.done"))Thread.Sleep(50);Console.WriteLine("{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"result\":\"FIXTURE_COMPLETED\",\"session_id\":\"fixture-reload-session\",\"permission_denials\":[]}");return prompt.Contains("LONG")?0:1;}
}
