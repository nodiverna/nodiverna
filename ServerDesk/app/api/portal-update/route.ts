import {body,failure,HttpError,requireViewer,sameOrigin} from '@/lib/server/context';
import {requireMfa} from '@/lib/server/identity/mfa';
import {checkPortalUpdate,portalUpdateStatus,requirePortalUpdateOwner} from '@/lib/server/portal-update';

// Settings → Portal update (docs/self-hosting.md, "Portal updates"). Owners
// only. check asks for a release check and needs the live MFA session, like
// Check now on Agent releases. Nothing here installs an update.
const headers={'Cache-Control':'no-store'};
export async function GET(){try{return Response.json(await portalUpdateStatus(await requireViewer()),{headers});}catch(e){return failure(e);}}
export async function POST(request:Request){
 try{
  sameOrigin(request);const viewer=await requireViewer(),p=await body(request,4096);
  await requirePortalUpdateOwner(viewer);await requireMfa(request,viewer);
  if(p.action!=='check')throw new HttpError('apiError.request.invalid');
  return Response.json(await checkPortalUpdate(viewer),{headers});
 }catch(e){return failure(e);}
}
