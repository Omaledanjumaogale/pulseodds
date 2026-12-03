export function loginDestination(access:{isAdmin?:boolean;isSubscribed?:boolean;hasMasterPass?:boolean},requested='') {
  if(!access.isSubscribed)return '/checkout';
  const safe=requested.startsWith('/')&&!requested.startsWith('//')&&!requested.includes('\\');
  if(safe){if(requested.startsWith('/admin')&&!access.isAdmin)return '/predictor';return requested;}
  return access.isAdmin?'/admin':'/predictor';
}
