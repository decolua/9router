import { Link } from 'react-router-dom';
export default function LocalLink({ href, prefetch, scroll, replace, ...props }) {
  const download = props.download === true || typeof props.download === 'string';
  if (download || (typeof href === 'string' && href.startsWith('#'))) {
    return <a href={href} {...props} />;
  }
  return <Link to={href} replace={replace} {...props} />;
}
